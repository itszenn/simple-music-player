// Music library: every folder (at any depth) that directly holds audio files is
// an album. Tags are cached in tag-cache.json.
use crate::AppState;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::{
    collections::HashMap,
    fs,
    hash::Hash,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    },
    time::UNIX_EPOCH,
};
use tauri::{
    http::{header, Request, Response, StatusCode},
    AppHandle, Emitter, Manager,
};

const AUDIO_EXT: &[&str] = &["mp3", "m4a", "aac", "flac", "wav", "ogg", "oga", "opus", "webm"];
const IMG_EXT: &[&str] = &["jpg", "jpeg", "png", "webp", "bmp", "gif"];
const COVER_NAMES: &[&str] = &["cover", "folder", "front", "album", "albumart", "artwork"];
const CACHE_VERSION: u32 = 3; // bump when read_tags() reads new fields

pub fn is_audio_or_image(ext: &str) -> bool {
    let e = ext.to_lowercase();
    AUDIO_EXT.contains(&e.as_str()) || IMG_EXT.contains(&e.as_str())
}

#[derive(Serialize, Clone, Default)]
pub struct Library {
    pub root: String,
    pub albums: Vec<Album>,
    pub missing: bool,
}

#[derive(Serialize, Clone)]
pub struct Album {
    id: String,
    dir: String,
    name: String,
    artist: String,
    year: Option<i64>,
    genre: String,
    cover: Option<String>,
    tracks: Vec<Track>,
    // A folder of songs from many albums (a playlist or mix): named after the
    // folder, kept in file order, and crossfaded rather than played gapless.
    mix: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Track {
    id: String,
    url: String,
    title: String,
    artist: String,
    album: String,
    track: Option<i64>,
    disc: i64,
    genre: String,
    year: Option<i64>,
    duration: f64,
    rg: Option<f64>,
    rg_peak: Option<f64>,
    stamp: String,
    // Its own art, in mixes (other songs use the album's cover).
    #[serde(skip_serializing_if = "Option::is_none")]
    cover: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct Tags {
    title: Option<String>,
    artist: Option<String>,
    albumartist: Option<String>,
    album: Option<String>,
    year: Option<i64>,
    track: Option<i64>,
    disc: Option<i64>,
    genre: Option<String>,
    duration: Option<f64>,
    rg: Option<f64>,
    rg_peak: Option<f64>,
    stamp: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
struct FileEntry {
    m: f64,
    s: u64,
    t: Tags,
}

#[derive(Serialize, Deserialize, Clone)]
struct CoverEntry {
    m: f64,
    f: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Cache {
    v: u32,
    files: HashMap<String, FileEntry>,
    covers: HashMap<String, CoverEntry>,
}

struct Folder {
    dir: PathBuf,
    audio: Vec<PathBuf>,
    images: Vec<PathBuf>,
}

pub fn hash(s: &str) -> String {
    let d = Sha1::digest(s.as_bytes());
    d.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

fn ext_of(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

fn stem_of(p: &Path) -> String {
    p.file_stem().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default()
}

fn mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as f64 * 1e3 + d.subsec_nanos() as f64 / 1e6)
        .unwrap_or(0.0)
}

pub fn media_url(path: &Path) -> String {
    format!("http://media.localhost/{}", utf8_percent_encode(&path.to_string_lossy(), NON_ALPHANUMERIC))
}

fn find_album_folders(root: &Path) -> Vec<Folder> {
    fn walk(dir: &Path, depth: u32, found: &mut Vec<Folder>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        let (mut audio, mut images) = (vec![], vec![]);
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name.starts_with('$') {
                continue;
            }
            let Ok(ft) = e.file_type() else { continue };
            let full = dir.join(&name);
            if ft.is_dir() {
                if depth < 12 {
                    walk(&full, depth + 1, found);
                }
            } else if ft.is_file() {
                let ext = ext_of(&full);
                if AUDIO_EXT.contains(&ext.as_str()) {
                    audio.push(full);
                } else if IMG_EXT.contains(&ext.as_str()) {
                    images.push(full);
                }
            }
        }
        if !audio.is_empty() {
            found.push(Folder { dir: dir.to_path_buf(), audio, images });
        }
    }
    let mut found = vec![];
    walk(root, 0, &mut found);
    found
}

// A leading number in a tag value ("3", "3/12", "2019-05-01").
fn lead_num(s: &str) -> Option<i64> {
    let d: String = s.trim().chars().take_while(|c| c.is_ascii_digit()).collect();
    d.parse().ok()
}

// "-6.52 dB" -> -6.52
fn lead_float(s: &str) -> Option<f64> {
    let t = s.trim();
    let end = t.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == '+')).unwrap_or(t.len());
    t[..end].parse().ok().filter(|v: &f64| v.is_finite())
}

fn read_tags(file: &Path, cache: &Mutex<Cache>) -> Option<Tags> {
    use lofty::prelude::*;
    use lofty::tag::ItemKey;
    let meta = fs::metadata(file).ok()?;
    let (m, s) = (mtime_ms(&meta), meta.len());
    let key = file.to_string_lossy().into_owned();
    if let Some(hit) = cache.lock().unwrap().files.get(&key) {
        if hit.m == m && hit.s == s {
            return Some(hit.t.clone());
        }
    }
    let mut t = Tags::default();
    let opts = lofty::config::ParseOptions::new().read_cover_art(false);
    if let Ok(tf) = lofty::probe::Probe::open(file).and_then(|p| p.options(opts).read()) {
        t.duration = Some(tf.properties().duration().as_secs_f64());
        let tags: Vec<_> = tf.primary_tag().into_iter().chain(tf.tags().iter()).collect();
        let get = |k: ItemKey| tags.iter().find_map(|tag| tag.get_string(&k).filter(|v| !v.trim().is_empty()).map(str::to_string));
        t.title = get(ItemKey::TrackTitle);
        t.artist = get(ItemKey::TrackArtist);
        t.albumartist = get(ItemKey::AlbumArtist);
        t.album = get(ItemKey::AlbumTitle);
        t.genre = get(ItemKey::Genre);
        t.year = get(ItemKey::Year).or_else(|| get(ItemKey::RecordingDate)).and_then(|v| lead_num(&v)).filter(|y| *y > 0);
        t.track = get(ItemKey::TrackNumber).and_then(|v| lead_num(&v)).filter(|n| *n > 0);
        t.disc = get(ItemKey::DiscNumber).and_then(|v| lead_num(&v)).filter(|n| *n > 0);
        // ReplayGain (used by Sound Check); songs without it get measured by the player.
        t.rg = get(ItemKey::ReplayGainTrackGain).and_then(|v| lead_float(&v));
        t.rg_peak = get(ItemKey::ReplayGainTrackPeak).and_then(|v| lead_float(&v));
    }
    t.stamp = Some(format!("{m}:{s}")); // changes when the file changes
    cache.lock().unwrap().files.insert(key, FileEntry { m, s, t: t.clone() });
    Some(t)
}

fn pick_folder_image(images: &[PathBuf]) -> Option<PathBuf> {
    let named = |p: &PathBuf| stem_of(p).to_lowercase();
    for want in COVER_NAMES {
        if let Some(f) = images.iter().find(|i| named(i) == *want) {
            return Some(f.clone());
        }
    }
    let has = |p: &PathBuf, words: &[&str]| {
        let n = named(p);
        words.iter().any(|w| n.contains(w))
    };
    if let Some(f) = images.iter().find(|i| has(i, &["cover", "front", "folder", "large"])) {
        return Some(f.clone());
    }
    images.iter().find(|i| !has(i, &["small", "back", "thumb"])).or(images.first()).cloned()
}

fn find_cover(folder: &Folder, cache: &Mutex<Cache>, cover_dir: &Path) -> Option<PathBuf> {
    if let Some(img) = pick_folder_image(&folder.images) {
        return Some(img);
    }
    let key = folder.dir.to_string_lossy().into_owned();
    let n = folder.audio.len().min(3);
    embedded_art(&folder.audio[..n], &key, cache, cover_dir)
}

// The first embedded picture in `files` (front cover preferred), saved once into
// the covers folder. Cached under `key` until the first file changes.
fn embedded_art(files: &[PathBuf], key: &str, cache: &Mutex<Cache>, cover_dir: &Path) -> Option<PathBuf> {
    use lofty::picture::{MimeType, PictureType};
    use lofty::prelude::*;
    let first_m = mtime_ms(&fs::metadata(files.first()?).ok()?);
    if let Some(hit) = cache.lock().unwrap().covers.get(key) {
        if hit.m == first_m {
            match &hit.f {
                None => return None,
                Some(f) if Path::new(f).exists() => return Some(PathBuf::from(f)),
                _ => {}
            }
        }
    }
    let mut out = None;
    for file in files {
        let Ok(tf) = lofty::read_from_path(file) else { continue };
        let pics: Vec<_> = tf.tags().iter().flat_map(|t| t.pictures()).collect();
        let pic = pics.iter().find(|p| p.pic_type() == PictureType::CoverFront).or(pics.first());
        if let Some(p) = pic {
            if p.data().is_empty() {
                continue;
            }
            let ext = if p.mime_type() == Some(&MimeType::Png) { "png" } else { "jpg" };
            let _ = fs::create_dir_all(cover_dir);
            let f = cover_dir.join(format!("{}.{ext}", hash(key)));
            if fs::write(&f, p.data()).is_ok() {
                out = Some(f);
                break;
            }
        }
    }
    cache.lock().unwrap().covers.insert(key.to_string(), CoverEntry { m: first_m, f: out.as_ref().map(|p| p.to_string_lossy().into_owned()) });
    out
}

// Most frequent non-empty value; ties go to the one that reached the count first.
fn most_common<T: Eq + Hash + Clone>(values: impl IntoIterator<Item = Option<T>>) -> Option<T> {
    let mut counts: HashMap<T, usize> = HashMap::new();
    let (mut best, mut best_n) = (None, 0);
    for v in values.into_iter().flatten() {
        let n = counts.entry(v.clone()).or_insert(0);
        *n += 1;
        if *n > best_n {
            best_n = *n;
            best = Some(v);
        }
    }
    best
}

fn non_empty(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

// Natural order ("2 song" before "10 song"), ignoring case.
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    fn chunks(s: &str) -> Vec<(bool, String)> {
        let mut out: Vec<(bool, String)> = vec![];
        for c in s.to_lowercase().chars() {
            let d = c.is_ascii_digit();
            match out.last_mut() {
                Some((ld, buf)) if *ld == d => buf.push(c),
                _ => out.push((d, c.to_string())),
            }
        }
        out
    }
    let (ca, cb) = (chunks(a), chunks(b));
    for (x, y) in ca.iter().zip(cb.iter()) {
        let o = if x.0 && y.0 {
            let (nx, ny) = (x.1.trim_start_matches('0'), y.1.trim_start_matches('0'));
            nx.len().cmp(&ny.len()).then_with(|| nx.cmp(ny))
        } else {
            x.1.cmp(&y.1)
        };
        if o != std::cmp::Ordering::Equal {
            return o;
        }
    }
    ca.len().cmp(&cb.len())
}

// "01 - Song" -> (Some(1), "Song")
fn split_track_number(base: &str) -> (Option<i64>, Option<String>) {
    let digits: String = base.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() || digits.len() > 3 {
        return (None, None);
    }
    let rest = &base[digits.len()..];
    let trimmed = rest.trim_start_matches(|c: char| c.is_whitespace() || ".-_".contains(c));
    if trimmed.len() == rest.len() {
        return (None, None); // needs a separator after the number
    }
    (digits.parse().ok(), Some(trimmed.to_string()))
}

fn build_album(folder: &Folder, root: &Path, cache: &Mutex<Cache>, cover_dir: &Path) -> Album {
    let tags: Vec<Tags> = folder.audio.iter().map(|f| read_tags(f, cache).unwrap_or_default()).collect();
    struct Row {
        t: Track,
        albumartist: String,
        file: String,
        path: PathBuf,
    }
    let mut rows: Vec<Row> = folder
        .audio
        .iter()
        .zip(tags)
        .map(|(file, t)| {
            let base = stem_of(file);
            let (num, rest) = split_track_number(&base);
            let title = t.title.clone().filter(|s| !s.is_empty()).or(rest.filter(|s| !s.is_empty())).unwrap_or(base.clone());
            let albumartist = t.albumartist.clone().unwrap_or_default();
            let path = file.to_string_lossy().into_owned();
            Row {
                t: Track {
                    id: hash(&path),
                    url: media_url(file),
                    title,
                    artist: t.artist.clone().filter(|s| !s.is_empty()).unwrap_or(albumartist.clone()),
                    album: t.album.clone().unwrap_or_default(),
                    track: t.track.or(num),
                    disc: t.disc.unwrap_or(1),
                    genre: t.genre.clone().unwrap_or_default(),
                    year: t.year,
                    duration: t.duration.unwrap_or(0.0),
                    rg: t.rg.filter(|v| v.is_finite()),
                    rg_peak: t.rg_peak.filter(|v| *v > 0.0),
                    stamp: t.stamp.clone().unwrap_or_default(),
                    cover: None,
                },
                path: file.clone(),
                albumartist,
                file: file.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default(),
            }
        })
        .collect();
    let mix = is_mix(rows.iter().map(|r| r.t.album.as_str()));
    if mix {
        // Track numbers come from many albums, so play in file-name order.
        rows.sort_by(|a, b| natural_cmp(&a.file, &b.file));
        for (i, r) in rows.iter_mut().enumerate() {
            r.t.track = Some(i as i64 + 1);
            r.t.disc = 1;
            // Each song shows its own album's art.
            let key = r.path.to_string_lossy().into_owned();
            r.t.cover = embedded_art(std::slice::from_ref(&r.path), &key, cache, cover_dir).map(|c| media_url(&c));
        }
    } else {
        rows.sort_by(|a, b| {
            a.t.disc
                .cmp(&b.t.disc)
                .then(a.t.track.unwrap_or(9999).cmp(&b.t.track.unwrap_or(9999)))
                .then_with(|| natural_cmp(&a.file, &b.file))
        });
    }

    let parent = folder.dir.parent();
    let parent_name = parent
        .filter(|p| p != &root)
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let artist = if mix {
        // One artist's songs from several albums keep that artist.
        only_value(rows.iter().map(|r| non_empty(&r.albumartist).or_else(|| non_empty(&r.t.artist))))
            .unwrap_or_else(|| "Various Artists".into())
    } else {
        most_common(rows.iter().map(|r| non_empty(&r.albumartist)))
            .or_else(|| most_common(rows.iter().map(|r| non_empty(&r.t.artist))))
            .or(non_empty(&parent_name))
            .unwrap_or_else(|| "Unknown Artist".into())
    };
    for r in rows.iter_mut() {
        if r.t.artist.is_empty() {
            r.t.artist = artist.clone();
        }
    }
    let dir = folder.dir.to_string_lossy().into_owned();
    let folder_name = folder.dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let name = if mix { folder_name } else { most_common(rows.iter().map(|r| non_empty(&r.t.album))).unwrap_or(folder_name) };
    let cover = find_cover(folder, cache, cover_dir);
    Album {
        id: hash(&dir),
        dir,
        name,
        artist,
        year: if mix { None } else { most_common(rows.iter().map(|r| r.t.year)) },
        genre: most_common(rows.iter().map(|r| non_empty(&r.t.genre))).unwrap_or_default(),
        cover: cover.map(|c| media_url(&c)),
        tracks: rows.into_iter().map(|r| r.t).collect(),
        mix,
    }
}

// Songs from many different albums: at least 3 album names, and no album holds
// half of the songs. (A deluxe edition with a few renamed bonus tracks is not a mix.)
fn is_mix<'a>(albums: impl Iterator<Item = &'a str>) -> bool {
    let named: Vec<&str> = albums.filter(|a| !a.trim().is_empty()).collect();
    if named.len() < 3 {
        return false;
    }
    let mut counts: HashMap<String, usize> = HashMap::new();
    for a in &named {
        *counts.entry(a.trim().to_lowercase()).or_insert(0) += 1;
    }
    let top = counts.values().copied().max().unwrap_or(0);
    counts.len() >= 3 && top * 2 < named.len()
}

// The value every non-empty entry shares, if there is exactly one.
fn only_value(values: impl Iterator<Item = Option<String>>) -> Option<String> {
    let mut seen: Option<String> = None;
    for v in values.flatten() {
        match &seen {
            None => seen = Some(v),
            Some(s) if s.to_lowercase() == v.to_lowercase() => {}
            Some(_) => return None,
        }
    }
    seen
}

// Windows paths with backslashes, so ids and cache keys stay the same however
// the folder was typed (and match settings from earlier versions).
fn normalize(root: &str) -> PathBuf {
    PathBuf::from(root.replace('/', "\\"))
}

fn do_scan(app: &AppHandle) {
    let st = app.state::<AppState>();
    let root_s = st.music_root();
    let _ = app.emit("scan-status", serde_json::json!({ "scanning": true, "root": root_s }));
    let cache_file = st.user_dir.join("tag-cache.json");
    let mut cache: Cache = fs::read_to_string(&cache_file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    if cache.v != CACHE_VERSION {
        cache.files.clear(); // re-read tags once after an update
    }
    cache.v = CACHE_VERSION;
    let cache = Mutex::new(cache);

    let root = normalize(&root_s);
    let exists = !root_s.is_empty() && root.exists();
    let mut albums = vec![];
    if exists {
        let folders = find_album_folders(&root);
        let total = folders.len();
        let done = AtomicUsize::new(0);
        let cover_dir = st.cover_dir();
        // Keep disk reads and embedded cover extraction bounded on large libraries.
        let scan = || folders
            .par_iter()
            .map(|f| {
                let a = build_album(f, &root, &cache, &cover_dir);
                let n = done.fetch_add(1, Ordering::SeqCst) + 1;
                if n % 5 == 0 {
                    let _ = app.emit("scan-status", serde_json::json!({ "scanning": true, "root": root_s, "done": n, "total": total }));
                }
                a
            })
            .collect();
        albums = match rayon::ThreadPoolBuilder::new().num_threads(2).build() {
            Ok(pool) => pool.install(scan),
            Err(_) => folders.iter().map(|f| build_album(f, &root, &cache, &cover_dir)).collect(),
        };
    }
    if let Ok(s) = serde_json::to_string(&cache.into_inner().unwrap()) {
        let _ = fs::create_dir_all(&st.user_dir);
        let _ = fs::write(&cache_file, s);
    }
    let lib = Library { root: root_s.clone(), albums, missing: !exists };
    *st.library.lock().unwrap() = lib.clone();
    let _ = app.emit("scan-status", serde_json::json!({ "scanning": false, "root": root_s }));
    let _ = app.emit("library-updated", lib);
}

// Start a scan in the background (or queue one more if a scan is running).
pub fn request_scan(app: &AppHandle) {
    let st = app.state::<AppState>();
    let mut c = st.scan.lock().unwrap();
    if c.running {
        c.queued = true;
        return;
    }
    c.running = true;
    drop(c);
    let app = app.clone();
    std::thread::spawn(move || loop {
        do_scan(&app);
        let st = app.state::<AppState>();
        let mut c = st.scan.lock().unwrap();
        if c.queued {
            c.queued = false;
            continue;
        }
        c.running = false;
        st.scan_done.notify_all();
        break;
    });
}

pub fn scan_and_wait(app: &AppHandle) -> Library {
    request_scan(app);
    let st = app.state::<AppState>();
    let mut c = st.scan.lock().unwrap();
    while c.running {
        c = st.scan_done.wait(c).unwrap();
    }
    drop(c);
    let lib = st.library.lock().unwrap().clone();
    lib
}

// ---------- media:// — songs and covers for the UI ----------

fn mime_of(ext: &str) -> &'static str {
    match ext {
        "mp3" => "audio/mpeg",
        "m4a" | "aac" => "audio/mp4",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/ogg",
        "webm" => "audio/webm",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "gif" => "image/gif",
        _ => "application/octet-stream",
    }
}

fn plain(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(status).header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*").body(vec![]).unwrap()
}

// Serves files from the music folder and the extracted-cover folder only, with
// byte ranges so the player can seek, and CORS so Web Audio (Sound Check) can use them.
pub fn serve_media(app: &AppHandle, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    const CHUNK: u64 = 2 * 1024 * 1024;
    let raw = req.uri().path().trim_start_matches('/');
    let path = PathBuf::from(percent_decode_str(raw).decode_utf8_lossy().into_owned());
    let ext = ext_of(&path);
    if !is_audio_or_image(&ext) {
        return plain(StatusCode::FORBIDDEN);
    }
    let st = app.state::<AppState>();
    let lower = |p: &Path| p.to_string_lossy().replace('/', "\\").to_lowercase();
    let p = lower(&path);
    let allowed = [lower(&normalize(&st.music_root())), lower(&st.cover_dir())]
        .iter()
        .any(|r| !r.is_empty() && p.starts_with(&format!("{}\\", r.trim_end_matches('\\'))));
    if !allowed || p.contains("\\..\\") {
        return plain(StatusCode::FORBIDDEN);
    }
    let Ok(mut f) = fs::File::open(&path) else { return plain(StatusCode::NOT_FOUND) };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let range = req
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("bytes="))
        .and_then(|v| {
            let (a, b) = v.split_once('-')?;
            if a.is_empty() {
                let n: u64 = b.parse().ok()?; // last n bytes
                return Some((len.saturating_sub(n), len.saturating_sub(1)));
            }
            let start: u64 = a.parse().ok()?;
            let end = if b.is_empty() { (start + CHUNK - 1).min(len.saturating_sub(1)) } else { b.parse::<u64>().ok()?.min(len.saturating_sub(1)) };
            Some((start, end))
        });
    let resp = Response::builder()
        .header(header::CONTENT_TYPE, mime_of(&ext))
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    match range {
        Some((start, end)) => {
            if start >= len || end < start {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(vec![])
                    .unwrap();
            }
            let mut buf = vec![0u8; (end - start + 1) as usize];
            if f.seek(SeekFrom::Start(start)).is_err() || f.read_exact(&mut buf).is_err() {
                return plain(StatusCode::INTERNAL_SERVER_ERROR);
            }
            resp.status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
                .body(buf)
                .unwrap()
        }
        None => {
            let mut buf = Vec::with_capacity(len as usize);
            if f.read_to_end(&mut buf).is_err() {
                return plain(StatusCode::INTERNAL_SERVER_ERROR);
            }
            resp.status(StatusCode::OK).body(buf).unwrap()
        }
    }
}
