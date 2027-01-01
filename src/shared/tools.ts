// Tool catalog served over MCP and executed by the editor window.
// Keep descriptions short: some agents (Antigravity) cap the total size of MCP tool schemas.
import { CAPTION_PRESETS, LOOKS, RESOLUTION_PRESETS, TEXT_PRESETS, TRANSITION_TYPES } from './defaults.ts'

export interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  readOnly?: boolean
  /** ms the MCP layer waits for the editor; slow tools (transcribe, export) get more. */
  timeoutMs?: number
}

type S = Record<string, unknown>
const num = (description: string, extra: S = {}): S => ({ type: 'number', description, ...extra })
const int = (description: string, extra: S = {}): S => ({ type: 'integer', description, ...extra })
const str = (description: string, extra: S = {}): S => ({ type: 'string', description, ...extra })
const bool = (description: string): S => ({ type: 'boolean', description })
const strs = (description: string): S => ({ type: 'array', items: { type: 'string' }, description })
const obj = (properties: S, required: string[] = [], description?: string): S => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  ...(description ? { description } : {})
})
const anim = (what: string): S =>
  obj({ type: str('Animation', { enum: [...TRANSITION_TYPES] }), duration: num('Seconds') }, ['type', 'duration'], `${what} animation. On a clip that starts where another ends on the same track, animIn is a transition. null removes.`)

const timing = {
  start: num('Timeline start (s). Default: video/images append to the main track; other clips start at the playhead.'),
  duration: num('Seconds on the timeline'),
  trackId: str('Target track id (optional; picked automatically)')
}

export const TOOLS: ToolDef[] = [
  {
    name: 'get_project',
    description: 'Project overview: canvas, duration, playhead, selection, tracks, clips (compact), media assets, markers. Call first.',
    inputSchema: obj({ detail: bool('Include full clip properties') }),
    readOnly: true
  },
  {
    name: 'get_clip',
    description: 'All properties of one clip.',
    inputSchema: obj({ clipId: str('Clip id') }, ['clipId']),
    readOnly: true
  },
  {
    name: 'snapshot',
    description: 'Render frames of the edit as an image so you can see the result. Several times are tiled into one labeled contact sheet.',
    inputSchema: obj({
      time: num('Timeline time (s); default playhead'),
      times: { type: 'array', items: { type: 'number' }, maxItems: 9, description: 'Several times for a contact sheet' },
      width: int('Output width px per frame (default 640, max 1280)')
    }),
    readOnly: true
  },
  {
    name: 'list_components',
    description: 'Motion-graphics components for add_component, with their props and defaults.',
    inputSchema: obj({}),
    readOnly: true
  },
  {
    name: 'get_transcript',
    description:
      'Speech transcript of a clip (timeline-timed) or asset (source-timed). Transcribes locally on first use (can take a minute). Use it to find what to cut, highlights, titles.',
    inputSchema: obj({
      clipId: str('Clip with audio'),
      assetId: str('Or an asset id'),
      words: bool('Include per-word timings')
    }),
    readOnly: true,
    timeoutMs: 30 * 60_000
  },
  {
    name: 'detect_silences',
    description: 'Silent parts of a clip as timeline ranges (ffmpeg silencedetect).',
    inputSchema: obj({ clipId: str('Clip with audio'), thresholdDb: num('Silence below this level, default -35'), minDuration: num('Minimum silence seconds, default 0.4') }, ['clipId']),
    readOnly: true,
    timeoutMs: 10 * 60_000
  },
  {
    name: 'detect_scenes',
    description: 'Shot changes inside a video clip as timeline times.',
    inputSchema: obj({ clipId: str('Video clip'), threshold: num('0..1 sensitivity, default 0.35 (lower finds more)') }, ['clipId']),
    readOnly: true,
    timeoutMs: 10 * 60_000
  },
  {
    name: 'import_media',
    description: 'Import video/audio/image files by absolute path or http(s) URL. Returns asset ids. Optionally appends them to the timeline.',
    inputSchema: obj({ sources: strs('Paths or URLs'), addToTimeline: bool('Also add to timeline in order'), start: num('Timeline start for the first added clip') }, ['sources']),
    timeoutMs: 15 * 60_000
  },
  {
    name: 'add_clip',
    description: 'Put a media asset on the timeline. Without start, video/images append to the end of the main track.',
    inputSchema: obj({ assetId: str('Asset id'), ...timing, srcIn: num('Source start (s) for video/audio'), props: { type: 'object', description: 'Extra clip props (same as update_clips)' } }, ['assetId'])
  },
  {
    name: 'add_text',
    description: 'Add a text overlay.',
    inputSchema: obj(
      {
        text: str('Text; \\n for new lines'),
        ...timing,
        preset: str('Style preset', { enum: Object.keys(TEXT_PRESETS) }),
        style: { type: 'object', description: 'TextStyle overrides: fontFamily, fontSize, fontWeight, italic, color, align, lineHeight, letterSpacing, maxWidth(0..1), uppercase, stroke{color,width}, shadow{color,blur,x,y}, background{color,padding,radius}' },
        x: num('Center x 0..1'),
        y: num('Center y 0..1'),
        animIn: anim('Entrance'),
        animOut: anim('Exit')
      },
      ['text']
    )
  },
  {
    name: 'add_shape',
    description: 'Add a shape overlay (rect, ellipse, line, arrow, triangle, star). Sizes in project pixels.',
    inputSchema: obj(
      {
        kind: str('Shape', { enum: ['rect', 'ellipse', 'line', 'arrow', 'triangle', 'star'] }),
        ...timing,
        width: num('px'),
        height: num('px'),
        fill: str('CSS color or null'),
        stroke: str('CSS color'),
        strokeWidth: num('px'),
        radius: num('Corner radius px (rect)'),
        x: num('Center x 0..1'),
        y: num('Center y 0..1'),
        rotation: num('Degrees'),
        animIn: anim('Entrance'),
        animOut: anim('Exit')
      },
      ['kind']
    )
  },
  {
    name: 'add_component',
    description: 'Add a motion-graphics component (title card, lower third, progress bar, callout, counter, chart, subscribe button, emoji sticker...). See list_components for names and props.',
    inputSchema: obj({ component: str('Component name'), props: { type: 'object', description: 'Component props' }, ...timing, x: num('Offset center x 0..1 (default 0.5)'), y: num('Offset center y 0..1 (default 0.5)'), scale: num('Scale') }, ['component'])
  },
  {
    name: 'add_graphic',
    description: 'Add a vector graphic from SVG markup (icons, logos, illustrations, diagrams). Becomes an image clip.',
    inputSchema: obj({ svg: str('Complete <svg> markup with width/height or viewBox'), name: str('Name'), ...timing, x: num('Center x 0..1'), y: num('Center y 0..1'), scale: num('Scale; 1 fits canvas'), animIn: anim('Entrance'), animOut: anim('Exit') }, ['svg'])
  },
  {
    name: 'add_captions',
    description: 'Auto-captions from speech (transcribes as needed). Run after cutting. Replaces earlier captions clips unless keepExisting.',
    inputSchema: obj({
      clipIds: strs('Clips to caption (default: clips with sound from video files, else every clip with sound)'),
      preset: str('Look', { enum: Object.keys(CAPTION_PRESETS) }),
      mode: str('phrase = whole phrase, karaoke = phrase with active word highlighted, word = one word at a time, build = words fade in and stay', { enum: ['phrase', 'karaoke', 'word', 'build'] }),
      maxWords: int('Words per caption'),
      y: num('Vertical center 0..1'),
      highlightColor: str('Active word color'),
      style: { type: 'object', description: 'TextStyle overrides' },
      keepExisting: bool('Keep older captions clips')
    }),
    timeoutMs: 30 * 60_000
  },
  {
    name: 'update_clips',
    description: `Change properties of one or more clips (deep-merged). Props: name, start, duration, trackId, x, y, scale, rotation, opacity, flipH, flipV, filters{brightness,contrast,saturation,hue,sharpen(0..1),blur,grayscale,sepia,invert}, look(${Object.keys(LOOKS).join('|')}), blend, animIn, animOut, srcIn, speed, volume(0..2), muted, fadeIn, fadeOut, fit(contain|cover|fill), crop{left,top,right,bottom 0..1}, chromaKey{color,similarity,smoothness}|null, text, style{...}, shape{...}, props{component props}, captions{preset,mode,highlightColor,style}.`,
    inputSchema: obj({ clipIds: strs('Clip ids'), props: { type: 'object', description: 'Properties to set' } }, ['clipIds', 'props'])
  },
  {
    name: 'set_keyframes',
    description: 'Animate a clip property over time. Replaces that property\'s keyframes; [] clears. t is seconds from clip start. volume multiplies clip volume.',
    inputSchema: obj(
      {
        clipId: str('Clip id'),
        prop: str('Property', { enum: ['x', 'y', 'scale', 'rotation', 'opacity', 'volume'] }),
        keyframes: {
          type: 'array',
          items: obj({ t: num('Seconds from clip start'), v: num('Value'), ease: str('Easing into the next keyframe', { enum: ['linear', 'ease-in', 'ease-out', 'ease-in-out', 'hold'] }) }, ['t', 'v'])
        }
      },
      ['clipId', 'prop', 'keyframes']
    )
  },
  {
    name: 'split',
    description: 'Split clips at a timeline time (default: every clip under that time on unlocked tracks).',
    inputSchema: obj({ time: num('Timeline time (s)'), clipIds: strs('Only these clips') }, ['time'])
  },
  {
    name: 'trim_clip',
    description: 'Move a clip\'s edges to new timeline times; media in-points follow.',
    inputSchema: obj({ clipId: str('Clip id'), start: num('New start (s)'), end: num('New end (s)') }, ['clipId'])
  },
  {
    name: 'delete_clips',
    description: 'Delete clips. ripple closes the gap on their tracks.',
    inputSchema: obj({ clipIds: strs('Clip ids'), ripple: bool('Close gaps') }, ['clipIds'])
  },
  {
    name: 'cut_range',
    description: 'Remove a timeline range and close the gap (ripple). Default cuts all unlocked tracks; trackIds limits cutting to those tracks while others only shift.',
    inputSchema: obj({ start: num('Range start (s)'), end: num('Range end (s)'), trackIds: strs('Tracks to cut') }, ['start', 'end'])
  },
  {
    name: 'remove_silences',
    description: 'Cut silent pauses out of a speech clip (jump-cut edit), keeping other tracks in sync.',
    inputSchema: obj({ clipId: str('Speech clip'), thresholdDb: num('default -35'), minDuration: num('Shortest pause to cut, default 0.5'), padding: num('Seconds of pause kept around speech, default 0.12') }, ['clipId']),
    timeoutMs: 10 * 60_000
  },
  {
    name: 'remove_words',
    description: 'Cut specific spoken words (default filler words: um, uh, erm, ah, hmm) using the transcript.',
    inputSchema: obj({ clipId: str('Speech clip'), words: strs('Words to remove (case-insensitive)'), padding: num('Extra seconds removed around each word, default 0.02') }, ['clipId']),
    timeoutMs: 30 * 60_000
  },
  {
    name: 'auto_duck',
    description: 'Lower a music clip while people speak, using volume keyframes.',
    inputSchema: obj({ musicClipId: str('Music clip'), speechClipIds: strs('Speech clips (default: clips with sound from video files, else other clips with sound)'), duckVolume: num('Volume during speech 0..1, default 0.25'), fade: num('Ramp seconds, default 0.3') }, ['musicClipId']),
    timeoutMs: 10 * 60_000
  },
  {
    name: 'clip_action',
    description: 'duplicate | detach_audio (video sound to audio track) | freeze_frame (hold frame at time for duration) | close_gaps (on trackId).',
    inputSchema: obj(
      { action: str('Action', { enum: ['duplicate', 'detach_audio', 'freeze_frame', 'close_gaps'] }), clipId: str('Clip id'), trackId: str('Track id (close_gaps)'), time: num('Timeline time (freeze_frame)'), duration: num('Seconds (freeze_frame, default 2)') },
      ['action']
    )
  },
  {
    name: 'manage_tracks',
    description: 'Add, update (name, muted, hidden, locked, volume) or delete a track. Visual tracks higher in the list draw on top.',
    inputSchema: obj(
      { action: str('Action', { enum: ['add', 'update', 'delete'] }), trackId: str('Track id'), kind: str('For add', { enum: ['visual', 'audio'] }), name: str('Name'), muted: bool('Mute'), hidden: bool('Hide'), locked: bool('Lock'), volume: num('0..2') },
      ['action']
    )
  },
  {
    name: 'set_project',
    description: `Canvas and project settings. preset: ${RESOLUTION_PRESETS.map((r) => r.id).join(', ')}. Changing aspect ratio keeps clip positions (0..1).`,
    inputSchema: obj({ name: str('Project name'), preset: str('Resolution preset', { enum: RESOLUTION_PRESETS.map((r) => r.id) }), width: int('px'), height: int('px'), fps: num('Frames per second'), background: str('CSS color') })
  },
  {
    name: 'markers',
    description: 'Timeline markers (e.g. highlights, chapter points).',
    inputSchema: obj({ action: str('Action', { enum: ['add', 'delete', 'clear'] }), time: num('Seconds'), label: str('Label'), color: str('Color'), markerId: str('For delete') }, ['action'])
  },
  {
    name: 'player',
    description: 'Move the playhead, play/pause, or select clips in the UI so the user sees what you mean.',
    inputSchema: obj({ action: str('Action', { enum: ['seek', 'play', 'pause', 'select'] }), time: num('Seconds (seek)'), clipIds: strs('Clips (select)') }, ['action'])
  },
  {
    name: 'history',
    description: 'Undo or redo the last edit.',
    inputSchema: obj({ action: str('Action', { enum: ['undo', 'redo'] }), steps: int('Default 1') }, ['action'])
  },
  {
    name: 'export_video',
    description: 'Render the project to an MP4 (H.264/AAC). Starts in the background and returns the output path; progress shows in the app.',
    inputSchema: obj({ path: str('Output .mp4 path (default: Videos folder)'), crf: num('Quality 14 (best) .. 30 (smallest), default 18'), fps: num('Default project fps'), width: int('Default project width'), height: int('Default project height'), start: num('Range start'), end: num('Range end') })
  },
  {
    name: 'mimic_styles',
    description: 'Editing styles copied from finished videos (cuts, zooms, captions, flashes, sound). Without id: the list. With id: all numbers and the notes on how to edit in it. Read it before mimic_apply.',
    inputSchema: obj({ id: str('Style id') }),
    readOnly: true
  },
  {
    name: 'mimic_measure',
    description: 'Measure how a finished video file is edited: shots with zooms, flashes, captions, light, sound. Takes about half its length.',
    inputSchema: obj({ path: str('Video file'), rows: { type: 'array', items: { type: 'number' }, maxItems: 2, description: 'Top and bottom (0..1) of the captions, if they were not found' } }, ['path']),
    readOnly: true,
    timeoutMs: 15 * 60_000
  },
  {
    name: 'mimic_frames',
    description: 'Look at exact frames of a video file as one labeled sheet.',
    inputSchema: obj(
      { path: str('Video file'), times: { type: 'array', items: { type: 'number' }, maxItems: 16, description: 'Seconds' }, rows: { type: 'array', items: { type: 'number' }, maxItems: 2, description: 'Only the strip from top to bottom (0..1), e.g. the captions' }, width: int('px per frame, default 270') },
      ['path', 'times']
    ),
    readOnly: true
  },
  {
    name: 'mimic_save',
    description: 'Change a style that was learned from a video. Returns captions of that video next to the same words in the style, to compare.',
    inputSchema: obj(
      {
        id: str('Style id'),
        changes: { type: 'object', description: 'Fields to replace, nested as mimic_styles shows them; lists are replaced whole. captions.size follows the measured letter height when you change the font.' },
        rows: { type: 'array', items: { type: 'number' }, maxItems: 2, description: 'Top and bottom (0..1) of the captions, when they were not found or something else was measured: the style takes its caption numbers from there, before the changes' },
        samples: { type: 'array', items: obj({ t: num('Second at which the caption is at rest'), text: str('What it reads, exactly') }, ['t', 'text']), maxItems: 4, description: 'Captions to compare' }
      },
      ['id', 'changes']
    )
  },
  {
    name: 'mimic_apply',
    description:
      "Edit footage in a style: cuts it into framed, punched shots with captions, flashes, sounds and grading. Replaces the footage's clips on the timeline as one undo step. Without shots it drafts everything from the speech and the faces. Call again with only the lists you correct; the others stay. Returns the edit list. All times are source seconds of the footage.",
    inputSchema: obj(
      {
        style: str('Style id'),
        assetId: str('Footage (default: the video on the main track)'),
        shots: {
          type: 'array',
          description: 'In order. x, y = point to look at (a face), w = crop width, all 0..1 of the footage',
          items: obj(
            {
              in: num('s'), out: num('s'), assetId: str('Other footage'), layout: str('face = one crop, wide = whole picture in a box, split = two people', { enum: ['face', 'wide', 'split'] }), x: num('0..1'), y: num('0..1'), w: num('0..1, smaller = closer'),
              panels: { type: 'array', maxItems: 2, items: obj({ x: num('0..1'), y: num('0..1'), w: num('0..1') }, ['x', 'y', 'w']), description: 'split: top, bottom' },
              punch: str('Zoom at the start', { enum: ['in', 'out', 'none'] }), drift: num('Slow zoom, share per second'), follow: bool('Follow the face (default true)'), gain: num('dB'),
              enter: str('Transition into the shot instead of a plain cut', { enum: TRANSITION_TYPES.filter((t) => t !== 'typewriter') })
            },
            ['in', 'out']
          )
        },
        words: { type: 'array', description: 'Captions exactly as shown', items: obj({ t: num('s'), text: str('Text'), who: int('Speaker 1, 2, 3; 0 = action, white'), color: str('Hex'), assetId: str('Other footage'), new: bool('Starts a new line') }, ['t', 'text']) },
        flashes: { type: 'array', items: obj({ t: num('s'), color: str('Name of a flash of the style'), sound: str('Sound name; null = silent'), assetId: str('Other footage') }, ['t', 'color']) },
        text: str('Line on a frozen ending'),
        music: obj({ assetId: str('Audio asset'), from: num('s'), db: num('Against the voice; default from the style') }, ['assetId'])
      },
      ['style']
    ),
    timeoutMs: 30 * 60_000
  },
  {
    name: 'mimic_check',
    description: 'Render the current mimic edit small, measure it like the original and compare every number with the style. Returns the table and a picture: style above, this edit below.',
    inputSchema: obj({}),
    timeoutMs: 30 * 60_000
  },
  {
    name: 'batch',
    description: 'Run several editing tools in order as one undo step. Stops at the first error. Faster than separate calls.',
    inputSchema: obj(
      { operations: { type: 'array', items: obj({ tool: str('Tool name'), args: { type: 'object', description: 'Tool arguments' } }, ['tool']), description: 'Operations in order' } },
      ['operations']
    ),
    timeoutMs: 30 * 60_000
  }
]

export const TOOL_NAMES = new Set(TOOLS.map((t) => t.name))
export const toolTimeout = (name: string): number => TOOLS.find((t) => t.name === name)?.timeoutMs ?? 120_000

export const MCP_INSTRUCTIONS = `Cutwise is a video editor. These tools edit the project open in the app; the user watches changes live.
Model: time in seconds. Clip x/y are the clip center as 0..1 fractions of the canvas; font sizes and shape sizes are project pixels. tracks are listed top to bottom and upper visual tracks draw over lower ones; audio clips live on audio tracks. Clip types: video, audio, image, text, shape, component, captions.
animIn/animOut animate a clip's entrance/exit; when a clip starts exactly where another ends on the same track, its animIn is the transition between them.
To edit footage like another video or channel, use a style: mimic_styles, mimic_apply, look, correct, mimic_check.
Workflow: 1) get_project. 2) For spoken content, read get_transcript before cutting; use cut_range, remove_silences, remove_words. 3) Use batch for many edits. 4) Run add_captions after cuts. 5) Check results with snapshot before you finish. 6) Tell the user briefly what changed; they can undo with Ctrl+Z.`
