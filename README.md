# Simple Music Player

A small click-wheel music player for Windows, styled after the pocket MP3 players of the 2000s. Point it at a folder and every folder of songs inside becomes an album, with its cover art.

![Four shapes: Slim, Tower, Pocket and Compact](docs/hero.png)

## Download

Get **Simple-Music-Player-1.5.1-portable.exe** from the [Releases](../../releases) page. It is a single 5 MB file with nothing to install: put it anywhere and double-click it. It needs Windows 10 or 11 (it uses the Microsoft Edge WebView2 runtime, which Windows already includes).

The file isn't code-signed, so Windows SmartScreen may warn you the first time. Click **More info**, then **Run anyway**.

## Features

- **Automatic library.** Any folder that holds music counts as an album, at any depth. Tags and cover art are read for you, and the library updates by itself when you add or remove files.
- **Click wheel.** Drag around the wheel to scroll, click its edges for MENU, previous, next and play/pause, and press the center button to select.
- **Shelf.** Flip through your albums as 3D covers with reflections, then turn a cover over to see its songs.
- **4 shapes and 16 finishes**, glossy plastic or brushed metal, with a highlight color you can set yourself.
- **Sound Check** evens out loudness between songs.
- **Crossfade** between songs, with albums that flow together (live albums, mixes) played gapless.
- **Remembers where you left off:** last screen, play queue, song position and window position.
- **Close to tray** keeps the music playing after you close the window.
- Media keys, keyboard control, and 100% / 125% / 150% sizes.

## Shelf

![Shelf: album covers in 3D, and a cover turned over to show its songs](docs/shelf.png)

**Music › Shelf** shows your albums as 3D covers. Turn the wheel (or press ← / →) to flip through them. Press the center button to turn a cover over and see its songs, then pick a song to play it, or pick **Shuffle** at the top to play the album in random order. MENU turns the cover back. You can also click a side cover to jump to it.

Shelf is sorted by album title. Set **Settings › Shelf Order** to **Artist** to group albums by artist, oldest first.

## Skins

![All 16 finishes](docs/skins.png)

**Settings › Skin** has two parts you can mix freely:

- **Shape:** Tower (tall, big screen), Pocket (short and wide), Slim (narrow, tall screen), Compact (small, with end caps). The window resizes to fit.
- **Finish:** Onyx, Porcelain, Aluminum, Silver Ink, Graphite, Blush, Seaglass, Fern, Sunbeam, Tangerine, Plum, Cherry, Champagne, Powder, Pistachio and Ember. Turn the wheel to preview each one, press the center button to keep it, or press MENU to cancel.

Set **Highlight Color › Match Finish** to make the highlight follow the body color.

## Library

- The player watches your music folder: your **Music** folder by default, or another one set in **Settings › Music Folder**.
- Every folder that holds audio files counts as an album, at any depth (`Music/Artist/Album/` and `Music/Album/` both work).
- A folder of songs from many different albums (a playlist or mix) becomes one album named after the folder, by **Various Artists** (or by the one artist, if every song is theirs). Its songs play in file-name order, keep their own cover art, and crossfade into each other.
- Album name, artist and track order come from the files' tags. When a file has no tags, the player uses the folder and file names (`01 - Song.mp3` becomes track 1, "Song").
- Album art comes from `cover.jpg`, `folder.jpg` or `front.jpg` in the folder, or from art embedded in the songs.
- Supported formats: mp3, m4a (AAC), flac, wav, ogg, opus and webm. DRM-protected `.m4p` files and Apple Lossless (ALAC) files can't play.

## Controls

| Action | Mouse | Keyboard |
|---|---|---|
| Scroll / volume | Drag around the wheel, or use the mouse wheel | ↑ / ↓ |
| Select | Click the center button, or click a row | Enter / → |
| Back | MENU | Esc / Backspace / ← |
| Play / pause | ▶❚❚ at the bottom of the wheel | Space |
| Next / previous | ▶▶❚ / ❚◀◀ (hold to fast-forward / rewind) | Ctrl + → / Ctrl + ← |

On **Now Playing**, turning the wheel changes the volume. Press the center button to switch to seeking, then turn the wheel to move through the song. Media keys on your keyboard also work.

## Settings

| Setting | What it does |
|---|---|
| Skin | Shape and finish |
| Size | 100%, 125% or 150%; stays sharp at every size |
| Highlight Color | Match Finish, 10 presets, or any custom color |
| Shuffle / Repeat | Shuffle songs; repeat off, all or one |
| Sound Check | Evens out loudness. Uses ReplayGain tags when songs have them, and otherwise measures each song once in the background |
| Crossfade | Off to 12 seconds (default 4). Songs that follow each other on the same album play gapless instead |
| Shelf Order | Album or Artist |
| Close to Tray | Closing the window keeps playing. The tray icon has play/pause, next, previous, show and quit |
| Clicker | Wheel click sound, off to 100% |
| Music Folder / Rescan Library | Where your music is, and a manual rescan |

Settings, the tag cache and loudness measurements are saved in `%APPDATA%\simple-music-player`.

## Build from source

The app is written in Rust with [Tauri](https://tauri.app/). The player UI is plain HTML, CSS and JavaScript in `renderer/`; the Rust side in `src-tauri/` scans the music folder, reads tags, and handles the window and tray.

Requires [Rust](https://rustup.rs/) and the Microsoft C++ Build Tools.

```
cd src-tauri
cargo run
```

To build the portable .exe, run `cargo build --release` in `src-tauri`. The file is `src-tauri\target\release\simple-music-player.exe`.

## Credits

- Built with [Tauri](https://tauri.app/) and [Lofty](https://github.com/Serial-ATA/lofty-rs) (tag reading).
- UI font: [Inter](https://github.com/rsms/inter), SIL Open Font License 1.1.
- The album covers in the screenshots are made-up demo albums with generated art.

This is an independent fan project. It is not affiliated with or endorsed by Apple Inc.

## License

MIT, see [LICENSE](LICENSE). The Inter font (`renderer/fonts/inter`) is under the SIL Open Font License 1.1.
