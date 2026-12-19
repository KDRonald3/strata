# Designing Strata

A designer returns to an OS sketch after a release. They remember discussing driver upgrades, but they only recall the phrase “granular kernel architecture.” They need to see their own words, the boundary those words refer to, and how the boundary changed. Strata makes the same evidence reachable from a component, a search result or a discussion.

## Keep two views of one project

The desktop default keeps a long explanation or command output beside the diagram. The [chat divider](../src/components/ChatPanel.tsx) lets a designer give a code sample more room, then reset the width with a double-click or `Enter`. Below 850 pixels, the drawing opens first and chat uses a drawer so both surfaces have room for readable text.

**Canvas mode** and **Show chat** switch between two views of the same discussion. The shortcut is `Alt+J`. A designer can find an earlier decision in chat, open it on the diagram and continue writing the same reply. [Layout switching](../src/state.ts) preserves the draft, selection, running agents and pending proposals. A fresh canvas question stays separate from older discussions.

## Give the first sketch a useful shape

**Sketch a first design** fills in an editable request on an empty canvas. The designer can specify a constraint such as “A failed driver must restart without rebooting” before sending anything to T3 Code. The proposed diagram remains a preview until the designer accepts it.

When a first sketch leaves component positions open, the [layout algorithm](../src/lib/arrange.ts) uses connections to group related steps and order them. Existing drawings keep their positions when new components arrive. **Arrange by connections** and **Arrange in a grid** act on a selection. The [placement check](../src/lib/tidy.ts) protects frame boundaries and other components. One undo restores the earlier positions.

## Open a discussion on its subject

In Canvas mode, selecting a component exposes drawing tools. Opening its decision reveals the source passage in that component’s place. Nearby objects shift to make room and connections follow them. The [temporary layout](../src/lib/expand.ts) lives outside the saved design, so reading a discussion creates no changes to review or undo. The [view calculation](../src/lib/projection.ts) keeps text at a readable size. On narrow screens the subject sits above the passage.

[VIKI](https://people.engr.tamu.edu/shipman/viki/training/zoom.html) and [Pad++](https://www.cs.umd.edu/projects/hcil/pad++/papers/uist-94-pad/uist-94-pad.pdf) explored readable detail at different zoom levels in the 1990s. [Figma’s UI3 retrospective](https://www.figma.com/blog/our-approach-to-designing-ui3/) describes how a floating panel could obscure work or slow people down. Strata limits the expanded discussion to one subject at a time. The trade-off is a temporary shift in familiar positions. Closing the passage restores the drawing.

## Show one signal and preserve the evidence

A component can accumulate hundreds of messages. Its [visible marker](../src/lib/context.ts) gives priority to a running agent, then a pending proposal, a saved decision and an ordinary discussion. A proposal touching many components gets one proposal marker on the canvas. **Trace this choice** still includes the proposal on each affected item. At low zoom, labels shorten to **Why?** or a count of changes. Turning off markers leaves the history intact.

[Marshall and Rogers](https://people.engr.tamu.edu/shipman/viki/papers/echt92/echt92.html) observed people gathering evidence into compact piles beside the systems they described. [gIBIS](https://csis.pace.edu/~marchese/CS835/Readings/p303-conklin_gibis.pdf) documented the difficulty of forcing unfinished ideas into a formal argument. In Strata, the designer decides when a sentence deserves to become a decision. Several excerpts from one answer can refer to different components. Each [saved passage](../src/lib/discussions.ts) retains its source. Removing a decision leaves the original message intact.

## Make a search result a destination

[InkSeine](https://www.microsoft.com/en-us/research/publication/inkseine-in-situ-search-for-active-note-taking/) tied retrieval to the place where a person was thinking. [Graphologue](https://arxiv.org/pdf/2305.11473) linked diagram elements to source prose, and [Sensecape](https://arxiv.org/pdf/2305.11483) explored how to control the amount of detail on a canvas. Their tasks differed from OS design. Strata applies those ideas to a specific return journey.

In Orbit OS, the query `granular kernel architecture` points to a v2 discussion containing “independent” and “replace.” The subject was called **Kernel** then and **Microkernel** today. [Search](../src/lib/documents.ts) follows recorded item identifiers through the rename. The passage opens on the current component and links back to v2. If the item has disappeared, a saved version can still provide the context. An unlinked discussion remains accessible at the canvas or project level.

A person typing only `kernel` might want the old diagram, the present component or the reason for the change. The first few results offer all three, even when there are many snapshots. The **Kernel in v2** label tells the reader why the current component belongs there. A question such as `why is the kernel shaped that way?` gives the saved reason priority. If only one excerpt was kept on the requested subject, the result previews those words and reopens the excerpt. When more than one excerpt fits, the reader can inspect the full reply.

The [text index](../src/lib/search-engine.ts) works immediately. An optional [local model](../server/semantic.ts) ranks passages with related meanings. Project and category filters apply before ranking so an unrelated project cannot crowd out the right result. A long answer contributes one result, and a quoted phrase uses text search alone. **Back to results** in chat and **Back to search** on the canvas preserve the query and the reader’s place.

## Keep the destination with the request

An experiment depends on the computer, project, checkout, model and permissions chosen for it. Strata stores these choices with the [unsent draft](../src/lib/drafts.ts). Changing a project default leaves an earlier draft aimed at the same workspace. If a different T3 host or linked thread takes its place, Strata asks the designer to confirm where to send the request. A retry opens the request for editing before another run starts.

Independent assignments get separate T3 threads. Subagents can also work within a delegated task. **Agents** puts requests for input first and links back to the relevant discussion. **Open in T3 Code** takes the designer to T3 for approvals. The [runner](../server/t3-runner.ts) tracks command output and proposed design edits separately.

## Version a component independently

Orbit OS v4 and v5 can both use Microkernel v2. Opening the kernel for work takes the designer to the current draft. Following the version badge opens v2, including its own saved dependencies. A [project link](../src/lib/component-projects.ts) records both identities. The label on the parent diagram can remain “Reply endpoint” even after the child project starts exploring queues. Updating the parent is a separate, undoable choice.

A shared kernel can belong to several systems. The [switcher](../src/components/ProjectMenu.tsx) shows working copies under each parent. The [breadcrumb](../src/lib/project-path.ts) preserves the route taken in this tab, including saved versions and the component that opened them. The overview lists current and historical uses separately. An older OS snapshot remains navigable after its working copy switches kernels.

## Keep the effects of an action visible

The [agent review](../src/components/Focus.tsx) shows the reason, the changed fields and a **Before / Proposed** switch. When two proposals concern the same canvas, **Compare proposals** keeps the diagram at a common scale and follows the selected item across alternatives. A designer can compare a shared driver process with an isolated process per driver, inspect the changed IPC route and save both alternatives as versions without applying either. Each version records its source discussion.

Strata checks the proposal against the current drawing again when applying it. An unrelated edit can survive. If the same field changed twice, the [conflict view](../src/components/ProposalConflict.tsx) puts the original, current and proposed values together. The designer can prepare a revision request while retaining any earlier draft.

**Full canvas access** lets a designer move from discussing a proposal to requesting its implementation in the same conversation. Each activation is specific to one thread. The [server](../server/canvas-results.ts) rechecks the grant and applies one validated edit together with the answer. A revoked grant stays revoked for that run even if the switch is toggled back on. A receipt links to the affected items, including items the agent added. Undo restores the working design, keeping any saved version and independent subproject available.

Named versions capture the canvases together. The [version list](../src/components/Shell.tsx) keeps the comparison in view as the designer steps through snapshots. [Changed fields](../src/components/VersionChanges.tsx) expose differences in a component’s responsibilities even if the diagram looks the same. Restoring a previous design first saves unversioned work as a recovery snapshot. The restored version becomes the parent of the next save, so a discarded experiment and its alternative remain easy to identify.

**Ask about changes** turns two saved designs into the subject of a discussion. A question about a driver crash can travel with the exact pair of versions that motivated it. Clicking the version tag reopens that comparison even after other edits and saves. The [comparison context](../server/version-context.ts) includes notes, changed responsibilities and connections, prioritizing selected subjects when space is tight. The designer can edit or remove the attachment before sending. Any later proposal still targets the working copy.

This follows [Guidelines for Human-AI Interaction](https://www.microsoft.com/en-us/research/wp-content/uploads/2019/01/Guidelines-for-Human-AI-Interaction-camera-ready.pdf), especially the guidance on dismissal and correction, and [Introduction to Human-Computer Interaction](https://www.pokristensson.com/pubs/IntroductionToHumanComputerInteraction.pdf), §§18.4 and 28.3. One canvas action should have one understandable undo. A command in a T3 workspace has its own permissions and consequences. Its output remains attached to the discussion even when the designer rejects a proposed diagram change.

[Return to the user guide](../README.md)
