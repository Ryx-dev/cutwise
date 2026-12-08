# Cutwise

AI video editor. Desktop app built with Electron 45 and React 19, with an AI chat panel that edits your project.

## Features

- Timeline editing, components, captions and animation
- Media import and silence removal using ffmpeg/ffprobe
- Local Whisper transcription
- MCP support for Claude Code and Antigravity (ACP)
- Unit tests for ops, validation, media parsing and the audio graph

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
