import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ImageStore } from './images.ts'
import {
  boardSchema,
  uid,
  workspaceSchema,
  type Workspace,
  type Project,
  type Message,
} from '../src/lib/model.ts'
import { blankProject, exampleProject } from '../src/lib/example.ts'
import { planProjectDeletion } from '../src/lib/project-deletion.ts'
import { archiveImages, designImages } from '../src/lib/image-references.ts'
import { assertValidDesign } from '../src/lib/portable.ts'
import { assertProjectLinks } from '../src/lib/project-integrity.ts'
import { replaceBoard, type BoardUpdate } from '../src/lib/board-save.ts'
import { maxRequestBytes, maxRequestMiB } from '../src/lib/limits.ts'
import type { CanvasKey, CanvasScope, ProjectConnection, RemoteBinding, T3Target } from '../src/lib/remote.ts'

export class Conflict extends Error {}

// Reserve the same full-save envelope as assertWorkspaceFits, excluding the
// single byte occupied by the placeholder. A small edit must still fit later.
const envelopeBytes =
  Buffer.byteLength(JSON.stringify({ workspace: 0, revision: Number.MAX_SAFE_INTEGER, client: uid() })) - 1

function distinct(list: { id: string }[]) {
  if (new Set(list.map((item) => item.id)).size !== list.length)
    throw new Error('Every item needs a unique ID.')
}

function validateProject(project: Project, replies: Map<string, Message>) {
  distinct(project.versions)
  distinct(project.threads)
  for (const t of project.threads) {
    distinct(t.messages)
    for (const m of t.messages) {
      if (!m.runId) continue
      if (m.role !== 'assistant' || replies.has(m.runId))
        throw new Error('Each run must have a single assistant reply.')
      replies.set(m.runId, m)
    }
  }
  assertValidDesign(project.boards)
  const parentIds = new Set<string>()
  for (const v of project.versions) {
    if (v.parentId && !parentIds.has(v.parentId)) throw new Error('A version is missing its parent.')
    parentIds.add(v.id)
    assertValidDesign(v.boards)
  }
  if (project.baseVersionId && !parentIds.has(project.baseVersionId))
    throw new Error('The base version could not be found.')
}

// One owner, one document revision. Bindings live separately so importing a
// design cannot grant it access to a T3 thread or working directory.
export class Storage {
  readonly db: DatabaseSync
  readonly images: ImageStore
  workspace: Workspace
  revision: number
  private workspaceBytes: number
  private hasBoardEdits = false
  constructor(
    folder: string,
    private readonly remoteEnvironmentId?: string,
  ) {
    if (remoteEnvironmentId !== undefined && !/^[a-zA-Z0-9_-]+$/.test(remoteEnvironmentId))
      throw new Error('Invalid T3 Code environment ID.')
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(folder, 'workspace.sqlite'))
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS workspace(id INTEGER PRIMARY KEY CHECK (id=1), rev INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bindings(project TEXT, thread TEXT, config TEXT NOT NULL, PRIMARY KEY (project,thread));
      CREATE TABLE IF NOT EXISTS connection_owner(id INTEGER PRIMARY KEY CHECK(id=1), environment TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS canvas_keys(
        host TEXT, machine TEXT, native TEXT, project TEXT, thread TEXT, grant_data TEXT NOT NULL,
        PRIMARY KEY(host,machine,native),
        FOREIGN KEY(project,thread) REFERENCES bindings(project,thread) ON DELETE CASCADE
      );
      CREATE TRIGGER IF NOT EXISTS unbind_canvas_key AFTER UPDATE OF config ON bindings
        WHEN OLD.config->>'threadId' IS NOT NEW.config->>'threadId'
          OR OLD.config->>'environmentId' IS NOT NEW.config->>'environmentId'
        BEGIN DELETE FROM canvas_keys WHERE project=OLD.project AND thread=OLD.thread; END;
      CREATE TABLE IF NOT EXISTS board_edits(project TEXT, board TEXT, rev INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (project,board)) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS protect_board_edits BEFORE UPDATE ON workspace
        WHEN EXISTS(SELECT 1 FROM board_edits)
        BEGIN SELECT RAISE(ABORT,'Open the current version of Strata to recover recent canvas edits.'); END;
    `)
    this.images = new ImageStore(this.db)
    const row = this.db.prepare('SELECT rev,data FROM workspace WHERE id=1').get()
    this.revision = Number(row?.rev ?? 0)
    this.workspace = row
      ? workspaceSchema.parse(JSON.parse(String(row.data)))
      : { schema: 1, projects: [exampleProject()] }
    // The latest edit per board survives a crash. A full save (or normal
    // shutdown) folds these rows back into the original workspace format.
    for (const edit of this.db.prepare('SELECT * FROM board_edits ORDER BY rev').iterate()) {
      const board = boardSchema.parse(JSON.parse(String(edit.data)))
      if (board.id !== edit.board || Number(edit.rev) <= this.revision)
        throw new Error('Could not recover recent canvas edits.')
      // Only the latest edit per board survives. A reverse dependency may
      // be replayed before the edit that removed its predecessor.
      this.workspace = replaceBoard(this.workspace, String(edit.project), board, {
        recovering: true,
      }).workspace
      this.revision = Number(edit.rev)
      this.hasBoardEdits = true
    }
    assertProjectLinks(this.workspace)
    const payload = JSON.stringify(this.workspace)
    this.workspaceBytes = Buffer.byteLength(payload)
    if (!row) this.db.prepare('INSERT INTO workspace VALUES(1,0,?)').run(payload)
  }

  private transaction(revision: number, write: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const latest = this.db
        .prepare(
          'SELECT max(rev, COALESCE((SELECT max(rev) FROM board_edits), 0)) AS rev FROM workspace WHERE id=1',
        )
        .get()
      if (latest?.rev !== revision) throw new Conflict('The workspace was edited in another window.')
      write()
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  private snapshot(revision: number, payload: string) {
    this.db.exec('DELETE FROM board_edits')
    const write = this.db.prepare('UPDATE workspace SET data=?,rev=? WHERE id=1').run(payload, revision)
    if (!write.changes) throw new Conflict('The workspace was edited in another window.')
  }

  // Only edit a board already in this revision. Persist the fully assembled
  // board so a crash never leaves a dependent sequence of moves to replay.
  saveBoard(revision: number, projectId: string, update: BoardUpdate) {
    if (revision !== this.revision) throw new Conflict('The workspace was edited in another window.')
    const { board, previous, workspace } = replaceBoard(this.workspace, projectId, update)
    if (!('positions' in update)) this.images.validate(designImages([board]))
    const payload = JSON.stringify(board)
    const boardBytes = Buffer.byteLength(payload)
    const bytes = this.workspaceBytes + boardBytes - Buffer.byteLength(JSON.stringify(previous))
    if (bytes + envelopeBytes > maxRequestBytes)
      throw new Error(
        `Saving this canvas would exceed the ${maxRequestMiB} MiB workspace limit. Export large projects before removing them to make room.`,
      )
    this.transaction(revision, () => {
      const write = this.db
        .prepare('INSERT OR REPLACE INTO board_edits VALUES(?,?,?,?)')
        .run(projectId, board.id, revision + 1, payload)
      if (!write.changes) throw new Conflict('The workspace was edited in another window.')
    })
    this.workspace = workspace
    this.workspaceBytes = bytes
    this.hasBoardEdits = true
    return { revision: ++this.revision, previous, boardBytes }
  }

  save(
    revision: number,
    workspace: Workspace,
    attach?: { projectId: string; threadId: string; config: RemoteBinding },
    checkSize = false,
  ) {
    return this.commit(revision, workspace, this.workspace, attach, checkSize)
  }

  // The sole exception to immutable saved pins is explicit project deletion.
  // Compute the exact detachments from the committed graph. No caller can
  // supply replacements for the remaining versions through this operation.
  deleteProject(revision: number, projectId: string) {
    if (revision !== this.revision) throw new Conflict('Check the latest project links before deleting.')
    const { projects } = planProjectDeletion(this.workspace, projectId)
    if (!projects.length) projects.push(blankProject('Untitled project'))
    return this.commit(revision, { ...this.workspace, projects }, undefined)
  }

  private commit(
    revision: number,
    workspace: Workspace,
    previous: Workspace | undefined,
    attach?: { projectId: string; threadId: string; config: RemoteBinding },
    checkSize = false,
  ) {
    if (revision !== this.revision) throw new Conflict('The workspace was edited in another window.')
    distinct(workspace.projects)
    const replies = new Map<string, Message>()
    for (const p of workspace.projects) validateProject(p, replies)
    this.images.validate(archiveImages(workspace.projects))
    assertProjectLinks(workspace, previous)
    // Pins, decisions and proposal review are editable. A saved result cannot
    // be reverted to a placeholder by a stale draft carrying a newer revision.
    for (const p of this.workspace.projects)
      for (const t of p.threads)
        for (const m of t.messages) {
          if (!m.runId || m.finishedAt === undefined) continue
          const next = replies.get(m.runId)
          if (
            next &&
            (next.id !== m.id ||
              next.finishedAt !== m.finishedAt ||
              next.text !== m.text ||
              next.error !== m.error ||
              next.stopped !== m.stopped)
          )
            throw new Conflict('A finished agent reply changed. Reload the saved discussion.')
        }
    const payload = JSON.stringify(workspace)
    const bytes = Buffer.byteLength(payload)
    // A small discussion update must fit the same envelope as a full save.
    if (checkSize && bytes + envelopeBytes > maxRequestBytes)
      throw new Error(
        `Saving this discussion would exceed the ${maxRequestMiB} MiB workspace limit. Export large projects before removing them to make room.`,
      )
    this.transaction(revision, () => {
      this.snapshot(revision + 1, payload)
      if (attach) this.binding(attach.projectId, attach.threadId, attach.config)
      for (const old of this.workspace.projects) {
        const next = workspace.projects.find((p) => p.id === old.id)
        if (!next) this.removeBindings(old.id)
        else
          for (const t of old.threads) {
            const after = next.threads.find((n) => n.id === t.id)
            if (!after) this.removeBindings(old.id, t.id)
            else if (!t.archived && after.archived)
              this.db
                .prepare(
                  "DELETE FROM canvas_keys WHERE substr(project, instr(project, ':') + 1)=? AND thread=?",
                )
                .run(old.id, t.id)
          }
      }
    })
    this.workspace = workspace
    this.workspaceBytes = bytes
    this.hasBoardEdits = false
    return ++this.revision
  }

  // Local installations keep their original keys. A colon cannot occur in a
  // Strata project ID, so each pinned T3 host has a separate set of bindings.
  private bindingKey(projectId: string) {
    if (projectId.includes(':')) throw new Error('Invalid project ID.')
    return this.remoteEnvironmentId ? this.remoteEnvironmentId + ':' + projectId : projectId
  }

  // A deleted project or discussion is gone from every host. For a local key
  // instr returns zero and substr starts at the first character.
  private removeBindings(projectId: string, threadId?: string) {
    const sql = "DELETE FROM bindings WHERE substr(project, instr(project, ':') + 1)=?"
    if (threadId === undefined) this.db.prepare(sql).run(projectId)
    else this.db.prepare(sql + ' AND thread=?').run(projectId, threadId)
  }

  // A grant is valid only in the T3 installation that issued it. A new
  // installation must never inherit a project default or a thread target.
  useEnvironment(environmentId: string) {
    if (this.remoteEnvironmentId) {
      if (this.remoteEnvironmentId !== environmentId)
        throw new Error('T3 Code did not confirm the configured environment.')
      return
    }
    const previous = this.db.prepare('SELECT environment FROM connection_owner WHERE id=1').get()
    if (previous?.environment === environmentId) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (previous) this.db.exec("DELETE FROM bindings WHERE instr(project, ':')=0")
      this.db.prepare('INSERT OR REPLACE INTO connection_owner VALUES(1,?)').run(environmentId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  primaryId() {
    return (
      this.remoteEnvironmentId ??
      (this.db.prepare('SELECT environment FROM connection_owner WHERE id=1').get()?.environment as
        string | undefined)
    )
  }

  // One permission per native thread, even when attached in several projects.
  // The issuing discussion owns its lifetime. Its ID is not an access token.
  canvasKeyCount() {
    return this.db.prepare('SELECT count(*) AS n FROM canvas_keys').get()!.n
  }

  canvasKey(machine: string, native: string): CanvasKey | undefined {
    const row = this.db
      .prepare('SELECT grant_data FROM canvas_keys WHERE host=? AND machine=? AND native=?')
      .get(this.bindingKey(''), machine, native)
    if (row) return JSON.parse(String(row.grant_data))
  }

  setCanvasKey(
    projectId: string,
    threadId: string,
    machine: string,
    native: string,
    expected: string | null,
    scope: CanvasScope | null,
  ) {
    const binding = this.config(projectId).bindings[threadId]
    const thread = this.project(projectId).threads.find((t) => t.id === threadId)
    const current = this.canvasKey(machine, native)
    if (
      !thread ||
      thread.archived ||
      binding?.threadId !== native ||
      (binding.environmentId ?? this.primaryId()) !== machine ||
      (current?.id ?? null) !== expected
    )
      throw new Conflict('The agent or its read key changed. Reopen canvas read access.')
    const host = this.bindingKey('')
    if (!scope) {
      this.db
        .prepare('DELETE FROM canvas_keys WHERE host=? AND machine=? AND native=?')
        .run(host, machine, native)
      return
    }
    const key: CanvasKey = {
      id: uid(),
      projectId: current?.projectId ?? projectId,
      scope,
      createdAt: Date.now(),
    }
    this.db
      .prepare(
        `INSERT INTO canvas_keys VALUES(?,?,?,?,?,?)
      ON CONFLICT(host,machine,native) DO UPDATE SET grant_data=excluded.grant_data`,
      )
      .run(host, machine, native, this.bindingKey(projectId), threadId, JSON.stringify(key))
  }

  project(id: string) {
    const p = this.workspace.projects.find((p) => p.id === id)
    if (!p) throw new Error('Project not found.')
    return p
  }
  config(projectId: string): ProjectConnection {
    const result: ProjectConnection = { bindings: Object.create(null) }
    const key = this.bindingKey(projectId)
    for (const row of this.db.prepare('SELECT thread,config FROM bindings WHERE project=?').all(key)) {
      const data = JSON.parse(row.config as string)
      if (row.thread === '') result.target = data
      else result.bindings[row.thread as string] = data
    }
    return result
  }

  binding(projectId: string, threadId: string, config: T3Target | RemoteBinding | null) {
    const key = this.bindingKey(projectId)
    if (!config) this.db.prepare('DELETE FROM bindings WHERE project=? AND thread=?').run(key, threadId)
    else
      this.db
        .prepare(
          'INSERT INTO bindings VALUES(?,?,?) ON CONFLICT(project,thread) DO UPDATE SET config=excluded.config',
        )
        .run(key, threadId, JSON.stringify(config))
  }
  close() {
    if (this.hasBoardEdits) {
      try {
        this.transaction(this.revision, () => this.snapshot(this.revision, JSON.stringify(this.workspace)))
      } catch {
        // Already durable. A full disk or stale writer must not lose the edits.
        console.warn('Strata will recover recent canvas edits on the next start.')
      }
    }
    this.db.close()
  }
}
