<img src="assets/icon.svg" width="44" height="44" alt="">

# Strata

Strata is a personal workspace for designing software systems. Draw a boundary, record the reason for it, and revisit the original discussion from the drawing. [T3 Code](https://t3.codes) can run experiments on your computers, propose changes and apply them directly when you enable **Full canvas access**.

## Start locally

Use Node.js 24.2 or newer, npm and a current browser. From the repository root, run the following in a POSIX shell.

```sh
ONNXRUNTIME_NODE_INSTALL=skip npm ci
npm run search:prepare
npm run build
npm start
```

Open [Strata on this computer](http://127.0.0.1:4317). The install flag skips optional GPU libraries.

On the configured Omarchy desktop, press `Super+Space` and choose **Strata**. On Linux, `npm run open` starts the server if needed and opens the app. The [launcher](scripts/open.sh) uses Bash, curl, jq, flock, setsid and either Omarchy or xdg-open. It logs to `$XDG_STATE_HOME/strata/server.log`, normally `~/.local/state/strata/server.log`. You can also run `npm start` to keep the server in the foreground and open the link above.

The optional `search:prepare` step downloads and verifies about 35 MB of [BGE Small model files](https://huggingface.co/Xenova/bge-small-en-v1.5) for English semantic search. Restart Strata if you install them later. Check indexing progress in **Settings → Local data**. Text search works immediately. Both modes run locally on the CPU.

### Omarchy laptop installation

Press `Super+Space` and choose **Strata**, run `strata`, or open [the local workspace](http://127.0.0.1:4317/strata). The app launcher reuses the open window. The laptop has its own private workspace. Use a project backup to move designs between installations. Linking computers in T3 Code lets you send work to those computers. It does not synchronize the two Strata databases.

The packaged [user service](scripts/linux/strata.service) starts on the first local request. After 90 seconds without inference it releases the search model, keeping the text index and saved vectors. A new semantic query can take about half a second while the model reloads. After all browser connections close, the server checks for active agents, pending results and unfinished indexing every three minutes. Once idle, it exits. The [listening socket](scripts/linux/strata.socket) stays available on `127.0.0.1:4317`.

To build a release on x86-64 Linux, install the dependencies above and run `npm run search:prepare`, then `npm run package:linux`. The build uses `rsvg-convert` and GNU tar. It writes the archive and prints its SHA-256 checksum without changing the live web assets. Copy `.local/strata-linux-x64.tar.gz` to the target machine and compare its checksum with the build output before extracting it.

On the target, use the following from the directory containing the archive. The installer expects Omarchy, a systemd user session, desktop-file-utils, curl, jq, flock and Node.js 24.2 or newer at `/usr/bin/node`. The archive includes the local model, CPU runtime, fonts and walkthroughs.

```sh
sha256sum strata-linux-x64.tar.gz
package_dir=$(mktemp -d)
tar -xzf strata-linux-x64.tar.gz -C "$package_dir"
"$package_dir/install.sh"
strata --start-only
```

Releases live under `~/.local/opt/strata/releases`. The installer verifies the contents and switches the `current` link. A running server keeps its previous build until it goes idle. Check startup with `systemctl --user status strata.socket strata.service` and `journalctl --user -u strata.service`. An inactive service with a listening socket is normal after closing Strata.

## Watch a walkthrough

Choose **Workspace actions → Walkthroughs** or press `?` and choose **Watch walkthroughs**. Select a chapter to start there. The recordings and English captions are bundled with Strata. Playback stays local and the browser remembers your place in each video.

| Recording   | Length | Where to start                                                                                                                                                                            |
| ----------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Split view  | 1:23   | Resize chat at 0:10. Carry a draft between layouts at 0:52.                                                                                                                               |
| Canvas mode | 7:09   | Find the kernel decision at 1:07. Explore two driver designs at 5:12 and ask about their differences at 6:33. The multi-agent sequence uses a simulation.                                 |
| T3 Code     | 1:48   | Connect at 0:09 and inspect a real process restart at 1:04. Two temporary T3 instances on one computer use a scripted model.                                                              |
| Subprojects | 7:09   | Go inside a kernel at 0:19. Reopen a nested version at 3:20. Sketch a car engine at 4:54. Connect I/O to an internal part at 5:45. See Full canvas access with a simulated agent at 6:30. |

## Two ways to work on one design

The default desktop layout opens with the diagram and chat side by side. Select a component or connection to include it in the next message. Choose **Canvas mode** at the top of chat to move the input onto the drawing and read a discussion on its subject. Choose **Show chat** to bring back the sidebar. `Alt+J` switches either way. For a single message, **Show on canvas** opens its passage alongside chat on desktop.

Drag the divider to resize chat. Double-click it to reset. With the divider focused, `←` widens chat and `→` narrows it by 16 pixels. Hold `Shift` for 64-pixel steps. `Home` and `End` select the minimum and maximum widths. `Enter` resets the width.

Below 850 pixels, Strata starts in Canvas mode and **Show chat** opens a drawer. **Canvas mode** closes the drawer. The browser remembers the layout and sidebar width. Both layouts share your selection, drafts, discussions, agent runs and pending proposals.

## Explore Orbit OS

The editable example includes four canvases, three versions and five discussions. Try this in **Canvas mode** before connecting T3 Code.

1. Press `Ctrl+K` and enter `granular kernel architecture`. Open the **Service boundaries** result about independent, replaceable parts. The original passage opens on the microkernel. Choose **Full discussion** to read the surrounding exchange, then **Back to canvas**.
2. Choose **Trace this choice**. Try **v2**, **v3** and **Today** to see how **Kernel** became **Microkernel**. Close the card. Select **Microkernel** and use **Open linked canvas** to inspect the IPC flow.
3. Return to **System overview** and open the proposal on **System services**. At low zoom it reads **3 changes**. Switch between **Before** and **Proposed** and inspect each change in **Isolate device drivers**. **Apply changes** accepts the entire proposal in one undoable step. Closing the review leaves it pending.

### Try two competing designs

Choose **New project**, name it and check **Start with Orbit OS and two driver proposals**. This creates a separate editable example. It works offline and leaves your first project intact.

1. Open **Share one driver service** on **System services**. Use **Compare proposals** or the arrows to switch to **Isolate device drivers**. Select the driver to compare responsibilities, then choose **View whole canvas** to see the IPC route change at the same zoom.
2. For each option, use **More review options → Save proposal as version** or press `Ctrl+S` during review. Each snapshot includes all canvases, your unversioned edits and the proposed changes. Both proposals remain pending. Your working copy and undo history stay in place.
3. Close the preview. In **Version history**, select **v5** and choose **v4** under **Compare with**. Open **Show changed fields** beside the driver to read the two policies. **View original proposal** takes you back to the reasoning.
4. Choose **Ask about changes**. Edit the draft to ask “If a storage driver crashes during a write, which design lets the other devices keep running?” Select the **v4 → v5** tag to revisit the comparison. You can leave the question as a draft and return to it later.

If a proposal conflicts with a recent edit, expand the affected item to compare **Original**, **Current** and **Proposed**. **Draft a revision request** prepares a follow-up you can edit before sending. If you already have unsent text, **Continue draft** keeps it.

## Start your own design

Choose **New project** from the project menu. Use **New canvas** in the canvas menu for another view of the same system. The Strata icon opens navigation. **Workspace actions → Settings** controls snapping, the grid and discussion markers.

On a blank canvas, use **Add component** to start drawing. For an agent-assisted draft, choose **Sketch a first design** in an empty chat or on the empty drawing in Canvas mode. Edit the suggested request and add your constraints. It waits for you to send it through T3 Code. Strata arranges a first set of unpositioned components by their connections. With the default access setting, review the proposal before applying it.

To tidy an existing drawing, select two or more components and open **Selection actions → Arrange by connections** or **Arrange in a grid**. If you use frames, select items inside the same frame. Leave frames and pen strokes unselected. One undo restores the previous positions. Connections stay intact.

## Give a component its own version history

A component is the outside view of a project. **Open as project** takes you inside to design its parts. The card stays in the parent and points to one saved version of the child. Each parent version keeps the exact links it had when you saved it. You can edit and save a child as often as you like without changing its parents.

1. In **Orbit OS**, right-click **Microkernel** and choose **Open as project**. Keep the copy of **IPC flow**. **Create and open** saves v1 and takes you to **Internals**. Follow the arrows between the trap handler, capability checks, interrupts and I/O, IPC, scheduler and memory management. Each of these parts can become a project in turn.
2. Select **IPC** and choose **Open linked canvas** to see a message exchange. Right-click **Reply endpoint** and choose **Open as project** again. Its first canvas shows the reply slot, capability, delivery and wake signal. The breadcrumb lets you return to the kernel or jump directly to Orbit OS.
3. Back in Microkernel, save **Single reply** as v2. Choose **Use v2 in Orbit OS** to change the parent’s working copy. If several components use this project, choose the one to update. Save an OS version to record the combination. A second OS release can keep Microkernel v2 while changing the shell.
4. Click the **v2** badge to see that saved kernel on its own. Choose **Open working copy** to edit the current design, or right-click the component and choose **Open project**. Use **Change project or version** to adopt a different release, replace the kernel project or **Unlink** it. Undo restores the working link. Saved designs remain intact.

### Draw your own internal design

For an **Engine** component in a **Car** project, enter `Piston → Connecting rod → Crankshaft` in **Internal parts**. A comma or new line starts another path. Type `Crankshaft -> Oil pump` on the next line to connect a fourth part to the same crankshaft. The initial drawing supports up to 40 parts and 80 connections. Every part and arrow is editable.

- Leave **Internal parts** blank to start empty. **Sketch internal design** drafts a request to T3 that you can edit before sending. The component’s original description gives T3 context for its responsibilities. The new project has separate discussions and needs its own workspace selection. Full canvas access starts off.
- If you already drew the parts on a linked canvas, the dialog previews the independent copy that will open first. A drawing containing a component with the enclosing name stays a separate reference. Clear the checkbox to leave linked drawings behind.
- The Orbit example includes ready-made internal designs. Choose **Enter my own** to replace the suggested starting parts. In a personal project, **Use Orbit example** is optional for matching names such as Microkernel, Scheduler and IPC. Existing projects and saved versions keep their drawings.

To reuse a design you already have, right-click a component and choose **Link existing project**. Select a project and one of its saved versions. A project with no versions offers **Save v1 and link**. The project menu nests working copies and marks projects with several parents **Shared**. Unlinking the last working reference returns the child to the top level. Links that would create a cycle are unavailable.

**Workspace actions → Subprojects** shows current links, available updates, and which working and saved designs use this project. Press `Ctrl+K`, search for `Microkernel v2` and choose **Versions** to find OS releases that used it. In **Version history**, follow **Subprojects** through a saved design to see its exact nested versions.

Choose **Delete project** from the project menu or **Project settings**. One confirmation lists the affected projects, saved versions and flows. Deletion permanently removes the project and its Strata discussions. Parent cards and connections stay, but their links to the deleted project are removed even in saved versions. Flows end at the nearest remaining component. Subprojects survive. Deleting the last project opens a blank one.

Strata discards queued messages for the deleted project and requests a stop for its running agents. Check T3 Code if a remote agent might still be working. T3 threads and files remain in place.

### Ask another agent through Strata

In **Chat** or **Agents**, choose **Ask agent**. On the canvas, open **Add context → Ask agent**. Choose a project and an agent, then send your question. You can reach another discussion in the same project or any project connected through current working copies, including siblings and ancestors or descendants at any depth. Intermediate projects receive nothing. Saved versions alone do not keep an unlinked project in the directory.

You can also tell your agent “Ask the OS architect who should acknowledge interrupts, then use the answer in your design.” The question and reply appear together in the agent’s activity. Follow the discussion link to see the other side. Strata saves both sides and keeps earlier exchanges searchable after unlinking.

Strata handles discovery, delivery and replies. T3 Code runs the selected agent in its existing discussion. The receiving agent needs an idle, writable discussion. Start one there or use **Discussions → Open from T3 Code**. You can ask directly before connecting the sending discussion. Your drafts and attachments stay in place.

Agents use `list_project_agents` and `ask_project_agent` on the [Strata MCP server](#let-an-agent-inspect-its-work). Strata checks the destination again before sending and returning the answer. On older sessions without these tools, Strata can accept one structured question and resume the original task with the answer. If that discussion changes in the meantime, read the answer in the receiving discussion. The **Ask agent** picker works independently of the tools.

An agent can contact another agent with the same or narrower computer permissions. The picker uses your own access level. The recipient runs in **Ask** mode with its existing computer permissions. Strata allows no canvas edits or forwarding in that turn and asks for a text reply without commands or file changes. Any later changes in the originating discussion follow its own access settings.

### Connect a flow to an internal part

In **Orbit OS**, open **Microkernel** as a project first, then go back to the OS. Choose **Workspace actions → Flows**, search for `devices` and select the existing **Microkernel → I/O devices** flow. Click **Reverse connection**. Under **To inside Microkernel**, choose **Interrupts & I/O**, then **Save changes**. The line now shows which part receives the interrupt. In **Flows**, choose **Open Interrupts & I/O** to jump directly to that part in the pinned version.

- Use **New flow** for a new connection on the current canvas, or draw it with the connector tool (`A`). Double-click any existing connection to edit it. Each end can point to a whole component or an internal part. If that part has its own subproject, another selector lets you continue into it.
- Saving a newer kernel does not move the OS connection. When you adopt the newer version, the flow follows the same part even if it was renamed. If it disappeared or you switch projects, Strata shows which flows would return to the outer component before you confirm. Undo restores the link and its previous routes.
- Ask T3 to make the same edit in review mode or with **Full canvas access**. For example, “Route the existing device interrupt flow from I/O devices to Interrupts & I/O inside the pinned Microkernel.”

## Paste an image

Copy a screenshot, click the canvas or a prompt, and press `Ctrl+V` (`⌘+V` on Mac). You can also drop a file or use the image button on the canvas and the paperclip in a prompt.

- **On the canvas**, drag a picture to move it and use its handles to resize it. Double-click for the original image. Images move through undo, autosave and version history with the rest of the diagram.
- **In Chat or Canvas mode**, click a thumbnail to zoom, copy or download the original. Use **×** to remove it from the draft. Send an image by itself for a review. To ask for a change, add instructions in your own words.
- **In a citation**, paste into its reply bubble. Strata keeps the image with that passage, even when several passages share a message. Each task in **Run agents** has its own attachments too.
- To send an existing picture, right-click it and choose **Attach to prompt**. Selecting an item adds a reference. To send the whole drawing as one image, choose **Add context → Attach canvas snapshot**.

Use still PNG, JPEG or WebP files up to 10 MiB each, 8,192 pixels per side and 24 megapixels. A single prompt can contain eight images across the message and all its cited replies. A canvas accepts eight at a time.

Strata stores each distinct image on the workspace host as soon as you add it. Removing a thumbnail or deleting an item does not erase the underlying bytes, since other drafts, undo history and versions may still use them. Sending a prompt with images shares those files with the selected model through the primary T3 computer. T3 currently rejects attachments for linked computers. **Decision** keeps the images local to Strata.

## Reply to a passage

Highlight part of an agent response in **Chat** and choose **Cite** or press `Alt+Enter`. A small editor opens beside the highlighted words. Write your reply there.

- **Save** or `Enter` puts the citation at the cursor in your draft. Leave the comment blank to keep just the quote. Clicking outside also saves it. Use `Shift+Enter` for a new line.
- Cite another passage and write a separate reply. Use the pencil on a citation to edit its comment, **×** to remove it, or click its text to find the source.
- **Send** or `Ctrl+Enter` (`⌘+Enter` on Mac) sends the whole draft, including every quote and its reply. One comment is enough to send. In Decision mode, **Save decision** keeps your words locally.
- **Cancel** or `Esc` dismisses the editor. If you changed the comment, choose **Discard** or **Keep editing**.

In **Agents**, highlight text in a preview or choose **Show response** to select from the entire answer. Your reply goes to that agent’s discussion. Other drafts stay in their own discussions. The same controls work on a canvas passage and in **Full discussion**.

Saved drafts stay in this browser. In a sent message, each reply appears under its quoted passage. Click the quote to return to the original words. Strata preserves these links in project backups and sends each comment with its selected text to T3 Code. A fresh import from T3 retains the replies as text.

## Save a reason and find it later

- To write a decision, select its subject and choose **Selection actions → Record decision**. Type your reasoning and choose **Save decision**. This works without a T3 connection. Future agent requests can include saved decisions.
- To save an exact quote, select a component, highlight text within one message and choose **Keep selection as decision**. In a canvas passage, choose **Keep selection**. Save several excerpts from one message if needed. Press `Ctrl+J` and choose **Decisions** to see each one. **Read original passage** shows a saved excerpt in context.
- For a simple bookmark, use **Pin message**. The **Pinned** search filter includes both bookmarks and decisions.

Press `Ctrl+K` and describe what you remember. Search includes archived discussions. Narrow the results to **Messages**, **Canvas**, **Versions** or **Pinned**. Choose **All projects** to search beyond the current project. Double quotes request a phrase. Use `↑` and `↓` to navigate, then `Enter` to open a result.

In Orbit OS, try `kernel`. The first results include the old **Kernel**, the decision about replaceable parts and today’s **Microkernel**. The label **Kernel in v2** beside **Microkernel** explains the connection. Try `why is the kernel shaped that way?` to bring the decision to the top. A saved passage can appear even when the author never named the component in the text.

A message result takes you to the passage and its design context. If a long reply contains several saved decisions, a search that identifies one of them opens that excerpt on its subject. Open a message’s version link to inspect the recorded design. **Back to discussion** returns to the same passage. Use **Back to results** in chat or **Back to search** on the canvas to restore the query, filters and selected result. **Jump to latest** returns to the end of a long chat.

After opening a canvas, component, connection or version from search, press `Ctrl+K` again. The same row is selected, even across projects. Use the arrow keys to visit a neighboring result or type to replace your question.

## Draw and navigate

Use `Cmd` for `Ctrl` on macOS. Press `?` for keyboard shortcuts.

| Task                  | Controls                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------- |
| Select and edit       | `V`, then double-click an item or select it and press `Enter`                            |
| Select several items  | Shift-click or drag a selection box                                                      |
| Draw                  | `C` component, `A` connector, `F` frame, `T` text, `N` note, `P` pen                     |
| Connect components    | Drag from a connection point or choose a source and destination with `A`                 |
| Navigate              | Space-drag to pan, wheel to zoom, `0` for 100%, `1` to fit all, `2` to fit the selection |
| Discuss the selection | `/` to focus the input, `@` to add a component, `Shift+Enter` for a new line             |
| Find earlier work     | `I` to trace one item, `Ctrl+J` for discussions, `Ctrl+K` for search                     |
| Workspace             | `Ctrl+\` for navigation, `Ctrl+.` for focus mode, `Esc` to leave it                      |
| Edit history          | `Ctrl+Z` to undo, `Ctrl+Shift+Z` to redo, `Ctrl+S` to save a named version               |

## Work with T3 Code

All agents run through T3 Code. Strata uses the local T3 installation by default, or a [primary on another computer](#run-t3-code-on-a-different-computer). [Link any other computers](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) in that T3 installation. To use your ChatGPT subscription, sign in to Codex with your ChatGPT account in T3 Code on the computer that will run the task. Your plan’s limits apply. Strata requires no separate API key.

1. Choose **Connect T3 Code** below chat, or open **Workspace actions → Settings → T3 workspace**. Leave **Access level** at **Supervised**. If prompted, enter a pairing code from the named T3 host. Confirm **Connect T3 Code**. Strata exchanges the one-time grant for a revocable [MCP session](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md).
2. Choose the **Computer**, then a **T3 project** or **New scratch folder**. A scratch folder gives each new thread its own directory. Choose a Codex model under **Model in T3 Code**. Check that **Thread permissions** is **Supervised** and choose **Use workspace**. New discussions in this project start with these settings.
3. Select a part and choose **Discuss**. **Ask** requests text. **Design** allows a canvas proposal. **Delegate** asks the agent to use subagents when available. **Decision** saves a local entry without starting an agent. For a code experiment, try **Selection actions → Run an experiment** and edit the prompt before sending.

| Connection access | What it permits                                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Read only         | Browse projects and import discussions                                                                                  |
| Supervised        | T3 asks for approval when required for edits or commands                                                                |
| Accept edits      | File edits may proceed automatically. T3 still checks commands                                                          |
| Auto              | T3 reviews commands and edits automatically and may request input                                                       |
| Full access       | Commands and file writes can proceed without prompting. The grant also includes settings and source control permissions |

**Check the computer and permissions before sending.** A request can include selected items, saved decisions, recent messages and other canvases in this project. Strata prioritizes references and abbreviates large designs. Even a text-only task can change files under T3 permissions. The connection, computer and model limit the available permissions. Undo and version restoration affect the diagram only.

### Let an agent inspect its work

Try “Inspect the canvas, move the interrupt path below the scheduler, then preview the result and fix any overlap.” With a vision-capable model on the primary T3 computer, **Inspect canvas** and **Preview canvas changes** appear in the activity list when the agent uses the tool. The agent can request the entire diagram or a close-up in canvas coordinates. The picture includes labels, arrows and pasted images. Chat and editor controls stay out of the frame.

Each inspection starts with the design at the beginning of the request. **Ask** can inspect existing canvases in the current project. In **Design** and **Delegate**, the agent can also preview its complete proposed changes, revise them and look again before submitting. The preview never modifies the project. Review and full-access rules apply to the final submission. A request key expires when the agent finishes or stops.

On an existing discussion, T3 handles image attachments and structured canvas proposals in separate turns. For an image with written edit instructions, Strata first verifies receipt of the pictures in that discussion, then sends the instructions and requests the structured result. This can take an extra model turn. A fresh discussion can take both together.

To set this up on another installation, install Chromium on the Strata host with `npx playwright install chromium --only-shell` or set `STRATA_CHROMIUM_EXECUTABLE` to an absolute path to a compatible Chromium browser. Build the production assets, including the snapshot page. On the primary T3 computer, add a Streamable HTTP MCP server named `strata` with the Strata workspace URL followed by `/api/agent/mcp`. Use the private HTTPS address when T3 runs on another computer. Start a new discussion if an already loaded session has the old tool list. Rendering runs on demand in an isolated offline browser and releases it after 15 idle seconds.

### Read canvases directly from T3 Code

Open **Agents** and select the key beside a discussion, or choose **Chat options → Canvas read access**. For a T3 thread you haven't linked yet, use **Open from T3 Code** first. Select a scope and choose **Issue read key**. Each thread starts with access off.

- **This project** covers its working canvases and saved versions.
- **Project and subprojects** follows current links down through nested projects. Removing the last live link removes that route to the child, even when an older version still references it.
- **All projects** includes every current and future project in this workspace.

In that same T3 thread, try “Use `read_canvas` to inspect the design and implement the scheduler.” The tool lists permitted projects, canvases and versions, then reads components, notes, connections and image snapshots. If an older session lacks the tool, choose **Restart agent session** in T3 Code’s command palette when idle. The thread keeps its history.

Use the same dialog to change the scope or **Revoke key**. The key follows the native thread across renames and repeated imports. Archiving its original Strata discussion or deleting its original project revokes it. Disconnecting T3 pauses reads. Revocation stops future reads and cannot erase material already received. The key gives no access to discussion history, messaging or editing through this tool. An agent with unrestricted computer access can still use the permissions of your operating system account.

#### Install the canvas reader

On each computer running Codex through T3, keep [the stdio connector](scripts/strata-reader.mjs) in a trusted location outside project checkouts. Use Node.js 24.2 or newer. Run the following once from the repository or packaged release to create a machine signing key.

```sh
umask 077
reader="$HOME/.local/share/strata-reader"
mkdir -p "$reader"
cp scripts/strata-reader.mjs "$reader/"
node "$reader/strata-reader.mjs" --init "$reader/identity.pem" > "$reader/public.pem"
```

1. Copy only `public.pem` to the Strata host as `<Strata data directory>/canvas-readers/<T3 environment ID>.pem`. Use the executing computer’s T3 environment ID. Restart Strata when idle to load the public key.
2. Add a stdio MCP server named `strata_canvas` in T3 with the absolute Node executable as its command. Supply four arguments in order — the absolute connector path, Strata’s HTTPS origin without a trailing slash (or `http://127.0.0.1:4317` on the same host), the T3 environment ID and the absolute path to `identity.pem`. Keep the existing `strata` HTTP server for turn-specific tools.

The connector signs each request using the thread ID T3 supplies to the process. Strata checks the current key for that computer and thread on every read. No secret goes in a prompt or project backup. Sessions without the T3 identity variables cannot read canvases through this connector.

### Full canvas access

In **Design** or **Delegate**, turn on **Full canvas access** below the message box. Try “Implement the changes we agreed on and add them to the canvas.” The switch starts off in new discussions and stays on for this one until you turn it off or archive it. **Ask** stays text-only and **Decision** stays local. A new prompt on the canvas carries its choice into the discussion it creates.

An enabled agent can edit the working canvases of the current project, including shapes, drawings, frames, connections, arrangement, canvas links and subprojects. For an existing project link, name the project and a saved version. To change a child’s own design, open it and enable access in its discussion. T3’s command and file permissions are independent.

Strata checks the complete edit and saves it together with the answer, even if you close the tab. Expand **Applied and saved** to inspect the changed items. Use **Undo** while the edit is at the top of the open workspace’s undo history. Conflicting edits, cancellation and revoking access before a run finishes prevent that batch from being applied. Turning the switch back on starts a fresh grant. A question can still get a text answer without any changes.

Autosave updates the working copy. Ask for a named version explicitly when you want a snapshot. Undo leaves saved versions, newly created subprojects and files on your computers intact.

### Computers, threads and agents

Choose **New chat** in the sidebar or **Discussions → New discussion** on the canvas to explore a separate question. Use the thread menu above chat to switch between recent discussions. `Ctrl+J` opens the full list.

Change the default for future discussions under **Settings → T3 workspace**. To override it for an unlinked discussion, choose the workspace beside the message input. Strata prefers Codex on first setup when available and keeps an explicit model choice when you change projects on the same computer. If that model becomes unavailable, choose a replacement. Drafts keep their references, mode, computer, project, model, permissions and worktree choice across reloads. If the T3 host or linked destination changes, confirm the destination before sending.

Use **Agents → Run agents** for parallel tasks. Each gets a separate thread. Choose **Text only**, **Can propose changes** or **Full canvas access** separately for each task. Use **Choose a different workspace** to send a task to another computer. For overlapping edits in a Git project, choose **Use a separate Git worktree**.

**Agents** lists tasks waiting for input first. Open a task to read its progress, expand a command to see available output or request a stop. Follow **Open in T3 Code** to answer questions and approve or reject commands and file edits.

While an agent is working, **Steer** (`Ctrl+Enter` or `⌘+Enter`) sends guidance into that turn. If it finishes before the agent reads the guidance, T3 may deliver it in the next turn. **Queue** (`Enter`) sends follow-ups in order once the current reply is saved. Use `Shift+Enter` for a new line. Images and version comparisons require **Queue**.

Expand a queued message to review it. Edit moves it back to the input. Stopping an agent, a failed turn, a change in access or a server restart pauses pending messages for review.

**Discussions → Open from T3 Code** imports a thread’s messages into local search. Use **Refresh from T3 Code** for later replies. Continuing requires an idle thread and sufficient access. Some linked computers only allow a connection to continue threads it started. Start a new discussion to change a linked thread’s computer, model or permissions.

If Strata loses contact, check the T3 thread first. Work may still be running. After a failed launch, **Retry** in chat or **Edit and retry** on the canvas puts the request back in the input with its chosen workspace. Check the destination and send when ready.

Disconnect under **Settings → T3 Code access**. If revocation fails, revoke access in T3 Code under **Sharing & access**.

### Run T3 Code on a different computer

Strata can use another T3 installation on the same tailnet as its primary computer. Projects, models, threads, links and approvals come from that installation. Strata keeps its designs and search index on the workspace host. When the primary is unreachable, the canvas stays usable and Strata waits for you to reconnect before sending work.

Set both `STRATA_T3_ORIGIN` and `STRATA_T3_ENVIRONMENT_ID` on the Strata service. Use the exact private HTTPS origin, such as `https://studio.tail123.ts.net`, without a trailing slash. Check its `/.well-known/t3/environment` response against the environment ID on the T3 computer. For the packaged installation, keep these two variables in a `[Service]` drop-in under `~/.config/systemd/user/strata.service.d/`. Run `systemctl --user daemon-reload` and restart `strata.service` once active agents have finished.

To pair or renew access, open **Sharing & access** in T3 Code on the primary, create a one-time code and enter it under **Settings → T3 Code access** in Strata. The expiry date appears there. Each primary has its own saved destinations. Remote session files live under `STRATA_DATA_DIR/t3/` and use the same private permissions as the local session. Removing both variables and restarting restores the local settings.

## Versions and backups

Strata autosaves the working copy. **Save version** snapshots all canvases together and starts a fresh undo history. Under **Workspace actions → Version history**, each snapshot opens on its own. To compare designs, use **Compare with** to choose another version or the working copy. Pan and zoom the two diagrams together. Choose **Before**, **After** or **Both**, or select a change to focus on it. **Show changed fields** lists the old and new values. **Exit comparison** returns to the selected snapshot.

When two saved versions differ, **Ask about changes** opens a separate discussion in **Ask** mode. Revisiting the same pair reopens your unsent question. The comparison tag in the draft or sent message opens the exact pair. **Remove comparison** detaches it and keeps your text. Only sending the question through T3 Code shares the attached versions’ notes and a summary of the differences. Large comparisons are abbreviated. Design edits always target the working copy. The saved versions remain intact.

With the version list focused, `↑` and `↓` step through snapshots, `Home` returns to the working copy and `End` selects the oldest snapshot. From a snapshot, `Tab` moves to **Compare with**. Press `Esc` in the list to leave history.

**Restore** asks for confirmation. Strata saves unversioned changes in a separate **Before restoring** snapshot first. Subsequent versions branch from the restored version. Discussions remain available across versions. Files on your computers are unaffected by restoring a diagram.

Choose a format under **Workspace actions → Export**.

| Format                         | Contents                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Project backup, `.strata.json` | Working copies, versions, conversations and their images, including linked projects and historical links            |
| Obsidian, `.canvas`            | One editable canvas. Embedded images reopen in Strata and appear as titles in Obsidian. External links become notes |
| Markdown                       | All canvases in the design, including descriptions, connections and embedded pictures                               |
| SVG or PNG                     | An image of the current diagram                                                                                     |

Use **Workspace actions → Import** to open a backup or an Obsidian canvas. Project and canvas archives can contain up to **256 MiB** including embedded images. Each workspace save has a **64 MiB** limit. It includes file references and excludes image bytes. Before adding a file, it checks how large the next save would be in UTF-8 across all projects. Restoring a backup alongside the original requires space for both copies.

Importing a project backup creates new, independent copies and reconnects every link within those copies. A subproject backup preserves its recorded questions and answers without including the rest of the parent discussion. Export the parent with its subprojects to keep navigation between them. Backups omit active jobs, queued messages, T3 destinations and canvas access grants. Keep backups private. They can contain all conversations and command output from every included project. If two windows make conflicting edits, use the save warning to download the affected draft before reloading the saved workspace.

## Local storage and development

Strata listens on loopback for one trusted user. Run one server per data directory. The database stays on the host when agents run elsewhere.

| Setting                      | Default                                                                                                                       |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                       | `4317`                                                                                                                        |
| `STRATA_DIST_DIR`            | `dist` in the repository, for the production build                                                                            |
| `STRATA_DATA_DIR`            | `$XDG_DATA_HOME/strata`, falling back to `~/.local/share/strata`                                                              |
| `STRATA_MODEL_DIR`           | `$XDG_CACHE_HOME/strata/search-v1`, falling back to `~/.cache/strata/search-v1`                                               |
| `STRATA_SEARCH_IDLE_MS`      | `0` keeps the model in memory. A positive duration uses on-demand, single-threaded inference. The laptop package sets `90000` |
| `STRATA_IDLE_MS`             | `0` keeps the server running. Applies only to socket activation. The laptop package sets `180000`                             |
| `STRATA_CHROMIUM_EXECUTABLE` | Playwright’s Chromium headless shell. Use an absolute path to select another Chromium installation                            |
| `T3CODE_HOME`                | `~/.t3`                                                                                                                       |
| `STRATA_T3_BINARY`           | Matching T3 runtime, then `t3` on `PATH`. Set an absolute executable path to override                                         |

`workspace.sqlite` holds projects, image files, thread links, run records and search vectors. After connection, the private `t3-session.json` contains a bearer token. Keep it out of shared folders and source control. Drafts, their destinations and interface preferences live in browser storage for the current origin. Project backups omit these browser settings and unsent drafts.

When just one canvas changes, Strata saves that canvas in the same database without rewriting all the discussions. A full save or clean shutdown merges these changes into the workspace snapshot. After a crash, reopen the current release to recover recent edits before switching to an older build. Use **Project backup** for a portable copy.

Use `npm run dev` for a local server with Vite. Run the type check and tests in a separate terminal.

```sh
npm run check
npm test
npx playwright install chromium --only-shell
npm run test:e2e
```

Browser tests use temporary workspaces and a simulated T3 server. Model unit tests run when the search files are installed. To exercise semantic search in browser tests, set `STRATA_E2E_MODEL_DIR` to the installed model directory before running `npm run test:e2e`. Set `STRATA_E2E_SEARCH_IDLE_MS=1200` as well to test laptop mode with a short model timeout.

### Test the installed T3 runtime

On Linux with user and network namespaces enabled, replace the path below with the absolute path to the installed T3 executable. This runs the suite with only loopback networking.

```sh
STRATA_TEST_T3_BINARY=/absolute/path/to/t3 \
  unshare --user --map-root-user --net sh -c 'ip link set lo up && exec "$@"' -- npm test
```

The [linked protocol test](tests/t3-live-protocol.test.ts) starts two temporary T3 instances on the same computer. A scripted provider runs real Node commands in both workspaces at once. The test checks that command output, follow-ups, version comparisons, proposals and imported transcripts stay with the right thread. It also follows a delegated child from launch through completion. This leaves the live ChatGPT account and physical remote computers untested.

See [Designing Strata](docs/design.md) for the interaction model and research.

## License

Strata is licensed under the [GNU General Public License, version 3 only](LICENSE) (`GPL-3.0-only`). Third-party components retain their own licenses. The Linux package includes the license texts and notices in its `licenses` directory.
