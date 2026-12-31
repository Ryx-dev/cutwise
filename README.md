# Cutwise

AI video editor. Desktop app built with Electron 45 and React 19, with an AI chat panel that edits your project.

## Features

- Timeline editing, components, captions and animation
- Media import and silence removal using ffmpeg/ffprobe
- Local Whisper transcription
- Mimic: copies the editing of a finished video (cuts, zooms, captions, flashes, sound) as a style, puts it on your footage and compares the two side by side
- MCP support for Claude Code and Antigravity (ACP)
- Unit tests for ops, validation, media parsing and the audio graph

## What's new in 0.2.0

### Features

- Redesigned editor: new layout and dark theme, and in-app dialogs instead of system pop-ups
- Missing media files are marked, and clicking one lets you find it again; clips keep their cuts and effects
- Paste images and videos into the AI chat
- Drop files anywhere in the window to import them
- New shortcuts: `Q` / `W` trim the start / end to the playhead, `Ctrl+B` splits, `N` toggles snapping, `Up` / `Down` jump between clips
- Better keyboard and screen reader support, and less motion when the system asks for it

### Changes

- Exports are about twice as fast (1080p went from 20 to 46 frames per second on the test machine)
- Export asks for another name instead of replacing a file, unless you picked that file with Browse; exports started by the AI chat still replace it
- Export stops and names the missing files instead of rendering black pictures
- New titles and elements are visible as soon as you add them
- Element tiles show what each element looks like, and shape clips have readable names
- Full screen is a plain viewer: a click plays or pauses

### Bug fixes

- Colors of HD files without a color tag and of HDR video (such as iPhone recordings) are now correct in exports
- Transparent WebM clips no longer export as solid boxes
- Volume keyframes and clips louder than 100% sound the same in the preview and the export
- Splitting or trimming between keyframes keeps the motion at the cut
- Freeze frames, slowed clips, trims and added clips no longer overlap other clips
- Delete, duplicate, nudge and the AI tools respect locked tracks
- Pasting clips into another project brings their media along
- Undo or redo after a save, and edits made during a save, count as unsaved changes
- Typing in a number field replaces the old number instead of adding to it
- Antigravity can now use the editor tools, and the chat cost is no longer counted twice

## Getting started

```sh
npm install
npm run dev
```

## Scripts

| Command             | What it does                          |
| ------------------- | ------------------------------------- |
| `npm run dev`       | Start the app in development mode     |
| `npm run build`     | Build the app                         |
| `npm start`         | Preview the built app                 |
| `npm run typecheck` | Type-check with `tsc`                 |
| `npm test`          | Run unit tests                        |
| `npm run dist`      | Build a Windows x64 installer         |

## AI chat

The chat panel drives Claude Code or Antigravity (`agy`). Install one of them first. The agent edits the timeline through Cutwise's built-in MCP server.
