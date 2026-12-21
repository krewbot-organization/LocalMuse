# Mac computer use

Computer use starts alpha (`alpha.cua`, off by default). It grants broad access to the owner's desktop.
See [setup](../../install.md#5-optional-extras). The assistant-level switch covers chat, workers, scheduled
tasks and background work. Enabling through settings_update needs an Ask-only card. Guests cannot enable
the feature, control it or use the owner's desktop. A hosted assistant additionally needs one-time local
consent on each Mac under Settings → Alpha features. The Mac app checks that grant on each call.

## Driver and transport

The Mac app installs the pinned [Cua Driver](https://pypi.org/project/cua-driver/0.73.7/) universal binary
on demand, verifies SHA-256 for the package and extracted executable and keeps the license alongside it.
A KrewBot update can change the version and hashes in CuaInstaller.swift. No Python installation is needed.
The app launches one private `mcp --direct --embedded` process at a time, with its own Accessibility and
Screen Recording grants. Stop can kill the process without touching other Cua clients. The browser
integration stays available. Desktop input can fill gaps and span applications.

The existing authenticated Mac bridge carries native tool discovery and calls. The server exposes Cua's
catalog through find_tools with a cua_ prefix. Standard Cua permissions apply. The model receives instructions
to verify authorization before consequential steps. It can miss a confirmation inside a click or script.
Only enable this for a trusted model and desktop. Close sensitive windows first.

After a rename Cua lists the file's folder to check the new name, and macOS guards some folders with a prompt of
their own, which the driver waits on. Setup therefore asks for Desktop, Documents and Downloads. A prompt for
another folder (an external disk, iCloud Drive) can still come up mid-task. `set_value` gets 20 seconds instead of
105: past that the app restarts the driver and tells the model that the rename may have gone through and that macOS
may be waiting for the user. The server then requires a fresh look before the next action.

## Queue and recovery

The server keeps device identities, tool schemas and job metadata in desktop.queue.v1. It never saves an
action payload for replay. A task stays on its chosen Mac. Multiple eligible Macs require an explicit choice.
The Mac queues tasks from all assistants and grants one control at a time. The server renews claims every
2.5 seconds while jobs exist. A Mac drops an abandoned claim after 45 seconds. The Mac checks for recent
user input before foreground actions and opaque batches. A focus grant lasts for that task.

Locks and disconnects interrupt input. When the same Mac returns the server wakes the chat and requires a
fresh observation before another action. A hosted assistant stays awake for up to 30 minutes while a task
waits on a connected Mac (queue, focus answer, unlock, driver setup). The desktop card's status and preview
polling does not count as use. A Mac cannot wake a suspended hosted machine, so a task waiting longer, or
on a Mac that went offline, resumes at the machine's next wake. Through the relay a result is limited to
16 MB: a larger one (a full-screen capture on a 5K or 6K display) returns an error asking for a smaller capture. The model checks timeliness and asks about uncertain effects.
Stop interrupts the active task and pauses the whole Mac queue until Resume queue. Disabling access clears
that assistant's work and leaves its future schedules intact. Already delivered input cannot be undone.

The chat card shows activity, queue and controls. Preview frames are requested only while the owner has
opened the preview. When Cua identifies the window, the Mac checks its process and window IDs before
capturing it, including floating panels. The app drops frames when the preview closes or backgrounds. Model screenshots travel
as MCP image blocks. They can pass through the hosted server and model provider. KrewBot does not add
them to saved chat messages or logs. Claude Code can write temporary MCP image files during a turn.
KrewBot hides those paths in chat and removes matching desktop images from the engine’s tool results
at turn end. A crash or interrupted cleanup can leave temporary files behind. Provider and engine
retention policies still apply.

## Mac release checks

Use a signed build with an empty TextEdit document and no sensitive windows open.

1. With the alpha off, verify that the Mac advertises no mac_cua tool and starts no driver. Enable it
   for a hosted assistant. Confirm the assistant cannot see or drive this Mac until locally authorized.
2. Grant KrewBot Accessibility and Screen Recording, then relaunch if requested. With Alpha features open,
   check that macOS asks to let KrewBot bypass its private window picker (one throwaway capture brings it up
   at setup instead of during a task; macOS repeats it about monthly), then to let KrewBot control the Finder
   (Cua renames files through it; asked once, when the other two are granted), then for the Desktop, Documents
   and Downloads folders, one by one. Check that the installer
   works on a clean Mac and that an altered executable fails verification or is replaced before launch.
3. From the paired phone, ask the assistant to put a unique test phrase in TextEdit. Keep working in
   another app and verify that a foreground action waits for consent. Open and close the preview. Check
   that no preview remains in history after reconnecting.
4. Start two tasks from different assistants. Verify that Stop interrupts the active task, leaves the
   second waiting and does not affect a separate standalone Cua client. Resume the queue explicitly.
5. Register two Macs and select one. Disconnect it after a step. Verify the other Mac receives no input.
   On reconnect, check for a fresh window inspection before input and no duplicate submission.
6. Queue a scheduled desktop task while locked. Revoke local access and verify that the queued action
   never runs after unlocking or granting access again. The schedule itself must remain in place.

### Coordinate check

On an unlocked console, run `swift apps/scripts/cua-click-target.swift` alongside the ordinary Mac app.
Use the printed pid and window ID in a KrewBot chat. Ask for a window PNG, a single coordinate click
on the upper left blue dot, then a fresh PNG with `max_dimension: 300` and a click on the remaining
blue dot. Use the screenshot pixel dimensions in each result, including the title bar. Pass the
corresponding capture ID when available. Ask for a final inspection. The target has no accessibility
buttons. Require two green dots and exactly two mouseDown events in the terminal near (125, 87) and
(391, 214) in content points. Close the window afterwards. A sent event alone does not count as a pass.

### Capture lifetime and tool discovery

KrewBot keeps the native catalog behind `find_tools`. Searching for an exact Cua tool name returns
only that tool. A chat may list tools it has previously discovered. Use `run_tool` with the native
`cua_` name. The private driver owns one session for the task, so KrewBot omits model-provided session
labels. Start each turn with a fresh inspection. KrewBot checks supplied click capture IDs against
captures returned to that turn and consumes the ID before dispatch. Cua still validates the target and
frame. A driver capture binding refusal pauses further input for the turn. After an action Cua can't confirm, KrewBot sends no
further action until the window is inspected again, and its refusal says nothing was sent. An error in which Cua says it
sent nothing (an ambiguous menu path, a field that didn't take focus, an input Cua refused) doesn't block the next action,
unless it timed out: a request that waited on a macOS prompt can still land after the owner allows it. A coordinate click in
the top-left corner of a window capture at least 400 × 200 pixels (x below 100, y below 60, where close and minimize sit)
is never sent (a click inside a run_steps batch isn't checked); the refusal points to Cmd+W, or an element_token for
another control there. A run_steps error always waits for a look: an earlier step may have acted. The instructions ask for
one desktop action per call, typing only into a named field (cua_set_value when it won't take focus), and closing windows
with Cmd+W or the menu rather than an unnamed title-bar button. An unplanned app or system dialog is answered with the choice that
keeps the task going and reported in the reply; the assistant asks first only when the choice deletes or overwrites
data, sends or shares, spends money, changes security or privacy permissions, or can't be undone.

For PNG window captures up to four megapixels, the server can report up to twelve pixel centers of
compact, filled color regions. These are geometric hints. They can miss controls and include decorations.
Check the image and prefer accessibility elements when available. The screenshot and native click
coordinates are unchanged.
