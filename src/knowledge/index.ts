import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { Role } from "../runtime.ts";
import type { RolePrinciple } from "../turn.ts";
import { openOperatorPrinciples } from "./operator-principles.ts";
import type { MemoryUsage, MemoryUsageStore } from "./memory-usage.ts";

export type RouterMemoryChange = { entry: string; text: string; replace?: string };

type SessionKnowledge = Pick<Options, "additionalDirectories" | "plugins" | "skills"> & {
  indexPaths: string[];
  guidance: string;
  hooks: NonNullable<Options["hooks"]>;
};

export interface Knowledge {
  memoryDir: string;
  memoryEntriesDir: string;
  memoryIndexPath: string;
  contactsDir: string;
  contactsEntriesDir: string;
  contactsIndexPath: string;
  skillsDir: string;
  operatorPrinciples: ReturnType<typeof openOperatorPrinciples>;
  readPrinciples(): Promise<readonly RolePrinciple[]>;
  readContactsIndex(): Promise<string>;
  readMemoryUsage(): MemoryUsage | undefined;
  observeContactSenders(senders: readonly { channel: string; id: string; name: string }[]): Promise<void>;
  refreshIndexes(): Promise<void>;
  stageRouterMemory(changes: readonly RouterMemoryChange[]): Promise<void>;
  session(role: Role): SessionKnowledge;
}

const memoryReadGuidance = "When prior conventions or known facts affect the decision, locate the matching entry with native Read or Grep on the shared memory index, then open only the relevant record.";
const memoryWriteGuidance = "Maintain confirmed lasting team facts during the ordinary turn with native Read, Write or Edit. Search the index first: edit the matching entry when the fact changes and add an entry only for a genuinely new durable topic. Leave unchanged facts alone; keep temporary work and compaction handoffs in the conversation or task ledger. Start with a single > lookup description and no separate title: one or two concise sentences that name the topic, when to open the record and what it helps decide; never copy or truncate Summary for the index. In the body write Summary:, **Why:**, **How to apply:**, and optional **Clues:** for useful source pointers. If the reason is not documented, say so rather than guessing. Update the record, not the generated index.";
const routerLearningGuidance = "Learn from conversations in this turn: when the user corrects a lasting rule, clarifies an ongoing preference or confirms a reusable team fact, update the matching memory now. Do not wait for a task to finish or a later compaction. Do not turn a one-off instruction into a lasting rule.";
const leadLearningGuidance = "Learn as you execute: when a native check verifies a reusable method, an actual failure cause or a confirmed correction, proactively save the minimum durable lesson in this turn, even while the task is still in progress, blocked or waiting. Cite the scope and condition that make the lesson apply. A newly verified operational workflow, the location of its durable configuration, and how to distinguish a successful effect from a probe are reusable facts. Record these together when applicable. Configuration location means the path and current client scope, never authorization contents. Do not save incident-specific output, current authentication status, credentials, guesses or routine progress. Do not delay work or its reply to look for a lesson. If the turn established or corrected a reusable lesson, you must either update the existing memory through native tools or append a private <round-memory>{\"receiptId\":\"native evidence tool ID\",\"entry\":\"matching memory path\",\"replace\":\"exact old text, if correcting\",\"text\":\"new durable Markdown\"}</round-memory> after the result. This is the existing handoff for a required durable lesson, not an optional note. The host saves it separately without holding the reply. Omit replace for a genuinely new entry; omit the marker if nothing new was verified. Exclude links or codes used to approve an operation, and all credentials.";
const contactGuidance = "When a sender, form of address or responsible person matters, use the private contacts index supplied in context without reopening it; open the matching profile only if you need details beyond the index. Distinguish namesakes using verified actor IDs and evidence, not the same display name. Put only verified identity, responsibilities and lasting preferences in one Markdown file per person; link names or identities only when verified. Update the same profile with native Edit when a named person's lasting responsibility is explicitly assigned or corrected in task context. Update the profile lookup description too if that responsibility helps find them. Do not create a profile from a name alone, infer a responsibility from one answer, or treat a one-off assignment as lasting. Temporary assignments belong in the task ledger; do not quote or attach the private profile in a channel.";

export function contactFactsForTurn(index: string, message: string): string[] {
  const query = message.normalize("NFKC").toLowerCase();
  const matches = new Map<string, { label: string; observedChannels: Set<string>; entries: number }>();
  for (const line of index.split(/\r?\n/)) {
    const found = /^- \[((?:\\.|[^\]\\])+)\]\(<(people\/[^<>]+)>\)(?: — (.*))?$/.exec(line);
    if (!found) continue;
    const label = found[1]!.replace(/\\([\\\[\]])/g, "$1");
    const name = label.normalize("NFKC").trim().toLowerCase();
    if (name.length < 2 || !query.includes(name)) continue;
    if (/^[a-z0-9_. -]+$/.test(name)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, part => "\\" + part);
      if (!new RegExp("(^|[^a-z0-9_])" + escaped + "($|[^a-z0-9_])").test(query)) continue;
    }
    const record = matches.get(name) ?? { label, observedChannels: new Set<string>(), entries: 0 };
    record.entries++;
    if (/^people\/observed-[a-f0-9]{64}\.md$/.test(found[2]!)) {
      const channel = /^Observed sender on ([a-z0-9_-]+);/i.exec(found[3] ?? "")?.[1];
      if (channel) record.observedChannels.add(channel === "dingtalk" ? "钉钉" : channel);
    }
    matches.set(name, record);
  }
  return [...matches.values()].slice(0, 6).map(record => {
    const name = JSON.stringify(record.label);
    if (record.entries > 1) return "Contact roster has separate entries for the displayed name " + name + "; use verified context to distinguish them, do not merge or guess.";
    return record.observedChannels.size
      ? "Verified contact: the Bot has received messages from the display name " + name + " on " + [...record.observedChannels].join(", ") + ". This alone does not confirm their legal name, position or duties. For an identity question, answer with the known contact identity first and mark only the missing details as unknown. Do not make or discuss an unrelated outreach request."
      : "Current contact roster contains " + name + ". If asked who this is, use the matching record and report only verified details, not an older absence or unrelated outreach.";
  });
}

const escapeLabel = (value: string) => value.replace(/[\\\[\]]/g, "\\$&");
const markdownPath = (value: string) => value.replace(/[%<>?#]/g, encodeURIComponent);

async function entryHeader(file: string) {
  const handle = await open(file, "r");
  try {
    const prefix = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(prefix);
    const [heading, summary] = prefix.subarray(0, bytesRead).toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (heading?.startsWith("> ")) return { title: heading.slice(2), summary: undefined };
    return {
      title: heading?.startsWith("# ") ? heading.slice(2) : basename(file, ".md"),
      summary: summary?.startsWith("> ") ? summary.slice(2) : undefined
    };
  } finally {
    await handle.close();
  }
}

async function replaceFile(path: string, content: string, createOnly = false) {
  const next = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(next, content, "utf8");
    if (createOnly) await link(next, path);
    else await rename(next, path);
  } finally {
    await unlink(next).catch(() => {});
  }
}

async function refreshIndex(directory: string, entryFolder: string, title: string) {
  const entries = join(directory, entryFolder);
  const matches = (await readdir(entries, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const lines = ["# " + title, ""];
  for (const { name } of matches) {
    const { title: label, summary } = await entryHeader(join(entries, name));
    const target = markdownPath(entryFolder + "/" + name);
    lines.push("- [" + escapeLabel(label) + "](<" + target + ">)" + (summary ? " — " + escapeLabel(summary) : ""));
  }
  const target = join(directory, "index.md"), index = lines.join("\n") + "\n";
  const previous = await readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (previous !== index) await replaceFile(target, index);
}

function indexUpdates(directory: string, entryFolder: string, title: string) {
  let pending = Promise.resolve();
  return () => {
    const next = pending.then(() => refreshIndex(directory, entryFolder, title));
    pending = next.catch(() => {});
    return next;
  };
}

function isEntry(directory: string, file: string) {
  const name = relative(directory, file);
  return name === basename(name) && name.endsWith(".md");
}

const principleRoles = new Set<string>(["router", "control", "work", "review"]);

async function readPrinciples(path: string): Promise<RolePrinciple[]> {
  const source = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  let scope: Role[] | "shared" | undefined;
  const principles: RolePrinciple[] = [];
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("## ")) {
      const heading = line.slice(3).toLowerCase();
      const roles = heading.split(",").map(role => role.trim());
      scope = heading === "shared" ? "shared" : roles.every(role => principleRoles.has(role)) ? roles as Role[] : undefined;
    } else if (line.startsWith("#")) {
      scope = undefined;
    } else if (scope && line.startsWith("- ")) {
      const text = line.slice(2).trim();
      if (text) principles.push(scope === "shared" ? { text } : { text, roles: scope });
    }
  }
  return principles;
}

export async function openKnowledge(dataDir: string, usage?: MemoryUsageStore): Promise<Knowledge> {
  const root = resolve(dataDir, "knowledge");
  const memoryDir = join(root, "memory");
  const memoryEntriesDir = join(memoryDir, "entries");
  const contactsDir = join(root, "contacts");
  const contactsEntriesDir = join(contactsDir, "people");
  const plugin = join(root, "skillset");
  const skillsDir = join(plugin, "skills");
  const manifestDir = join(plugin, ".claude-plugin");
  const memoryIndexPath = join(memoryDir, "index.md");
  const contactsIndexPath = join(contactsDir, "index.md");
  const principlesPath = join(memoryDir, "principles.md");

  await Promise.all([memoryEntriesDir, contactsEntriesDir, skillsDir, manifestDir]
    .map((path) => mkdir(path, { recursive: true })));
  try {
    await writeFile(join(manifestDir, "plugin.json"), '{"name":"cc-bot-knowledge"}\n', { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const refreshMemory = indexUpdates(memoryDir, "entries", "Shared memory");
  const refreshContacts = indexUpdates(contactsDir, "people", "Contacts");
  async function refreshIndexes() {
    await Promise.all([refreshMemory(), refreshContacts()]);
  }

  const categoryEntry = /^categories\/([^/]+)\/entries\/([^/]+\.md)$/u;
  const memoryRelative = (file: string) => relative(memoryDir, file).split(sep).join("/");
  function markdownLinkTarget(target: string) {
    try { return resolve(memoryEntriesDir, decodeURIComponent(target)); } catch { return undefined; }
  }

  let indexTail: Promise<void> = Promise.resolve();
  function refreshChangedMemory(files: ReadonlySet<string>) {
    const next = indexTail.then(async () => {
      const grouped = new Map<string, Set<string>>();
      for (const file of files) {
        const category = categoryEntry.exec(memoryRelative(file))?.[1];
        if (!category) continue;
        const paths = grouped.get(category) ?? new Set<string>();
        paths.add(file);
        grouped.set(category, paths);
      }
      if (grouped.size) {
        const indexes = await readdir(memoryEntriesDir, { withFileTypes: true });
        for (const index of indexes) {
          if (!index.isFile() || !index.name.endsWith(".md")) continue;
          const file = join(memoryEntriesDir, index.name);
          const content = await readFile(file, "utf8");
          const links = /^(- \[)((?:\\.|[^\]\\\r\n])*)(\]\(<([^>\r\n]+)>\))([^\r\n]*)$/gmu;
          const matches = [...content.matchAll(links)];
          const touched = new Set<string>();
          const descriptors = new Map<string, string>();
          for (const match of matches) {
            const target = markdownLinkTarget(match[4]!);
            const category = target && categoryEntry.exec(memoryRelative(target))?.[1];
            if (!target || !category || !grouped.has(category)) continue;
            touched.add(category);
            if (!grouped.get(category)!.has(target)) continue;
            const entry = await entryHeader(target).catch(error => {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              return undefined;
            });
            if (entry) descriptors.set(target, escapeLabel(entry.summary ?? entry.title));
          }
          if (!touched.size) continue;
          const linked = new Set<string>();
          let updated = content.replace(links, (line, start: string, label: string, link: string, target: string) => {
            const path = markdownLinkTarget(target);
            if (path) linked.add(path);
            const description = path && descriptors.get(path);
            return description ? start + description + link : line;
          });
          for (const category of touched) for (const path of grouped.get(category)!) {
            if (linked.has(path)) continue;
            const entry = await entryHeader(path);
            updated = updated.trimEnd() + "\n- [" + escapeLabel(entry.summary ?? entry.title) + "](<" +
              markdownPath(relative(memoryEntriesDir, path).split(sep).join("/")) + ">)\n";
          }
          if (updated !== content) await replaceFile(file, updated);
        }
      }
      if ([...files].some(file => isEntry(memoryEntriesDir, file))) await refreshMemory();
    });
    indexTail = next.catch(() => {});
    return next;
  }

  const pendingPath = join(memoryDir, "router-memory-pending.json");
  const pendingMemory = new Map<string, RouterMemoryChange>();
  const rememberChanges = (changes: readonly RouterMemoryChange[]) => {
    for (const change of changes) {
      if (!/^(?:categories\/[a-z0-9][a-z0-9_-]{0,79}\/entries\/|entries\/)?[a-z0-9][a-z0-9_-]{0,119}\.md$/.test(change.entry) || !change.text.trim()) continue;
      const category = categoryEntry.test(change.entry);
      if (category && !change.replace) continue;
      pendingMemory.set(JSON.stringify([change.entry, change.replace]), change);
    }
  };
  try {
    rememberChanges(JSON.parse(await readFile(pendingPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read pending Router memory");
  }
  async function savePendingMemory() {
    if (pendingMemory.size) await replaceFile(pendingPath, JSON.stringify([...pendingMemory.values()]));
    else await unlink(pendingPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  async function writeStagedMemory() {
    if (!pendingMemory.size) return;
    const applied = new Map<string, string>();
    for (const [key, change] of pendingMemory) {
      const path = change.entry.includes("/") ? join(memoryDir, change.entry) : join(memoryEntriesDir, change.entry);
      try {
        if (change.replace) {
          const current = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
          const at = current?.indexOf(change.replace) ?? -1;
          if (current !== undefined && current.includes(change.text)) {
            // The previous attempt may have written the body but not refreshed its index.
          } else if (current !== undefined && at >= 0 && current.lastIndexOf(change.replace) === at) {
            await replaceFile(path, current.slice(0, at) + change.text + current.slice(at + change.replace.length));
          } else {
            console.warn("Router memory correction no longer matches; preserved the current entry");
            pendingMemory.delete(key);
            continue;
          }
        } else {
          try {
            await replaceFile(path, change.text.trimEnd() + "\n", true);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
        const saved = await readFile(path, "utf8");
        const lesson = change.text.trimEnd();
        if (change.replace ? !saved.includes(lesson) : saved.trimEnd() !== lesson) {
          console.warn("Memory write did not match proposed content; preserved the existing entry");
          if (!change.replace) pendingMemory.delete(key);
          continue;
        }
        applied.set(key, path);
      } catch {
        console.error("Router memory update failed; kept for retry");
      }
    }
    if (applied.size) {
      try {
        await refreshChangedMemory(new Set(applied.values()));
        for (const key of applied.keys()) pendingMemory.delete(key);
      } catch {
        console.error("Router memory index refresh failed; kept for retry");
      }
    }
    await savePendingMemory().catch(() => console.error("Could not update pending Router memory"));
  }
  let memoryTail: Promise<void> = Promise.resolve();
  function stageRouterMemory(changes: readonly RouterMemoryChange[]) {
    const next = memoryTail.then(async () => {
      if (changes.length) {
        rememberChanges(changes);
        await savePendingMemory();
      }
      await writeStagedMemory();
    });
    memoryTail = next.catch(() => {});
    return next;
  }

  async function observeContactSenders(senders: readonly { channel: string; id: string; name: string }[]) {
    if (!senders.length) return;
    const files = await readdir(contactsEntriesDir, { withFileTypes: true });
    const known = new Set(files.filter(file => file.isFile() && file.name.endsWith(".md")).map(file => file.name));
    // Preserve existing curated records. A display-name match is not an identity link.
    const curatedNames = new Set(await Promise.all([...known].filter(name => !/^observed-[a-f0-9]{64}\.md$/.test(name))
      .map(async name => (await entryHeader(join(contactsEntriesDir, name))).title.normalize("NFKC").trim())));
    let changed = false;
    for (const { channel, id, name } of senders) {
      const label = name.normalize("NFKC").trim().replace(/[<>]/g, "");
      if (!label || label.length > 100 || !id.trim() || !/^[a-z0-9_-]{1,40}$/i.test(channel) ||
          /[\p{Cc}\p{Cf}]/u.test(label) || curatedNames.has(label)) continue;
      const key = createHash("sha256").update(JSON.stringify([channel, id])).digest("hex");
      const file = "observed-" + key + ".md";
      if (known.has(file)) continue;
      const identity = JSON.stringify({ channel, senderId: id });
      const profile = "# " + escapeLabel(label) + "\n\n> Observed sender on " + channel +
        "; responsibilities and preferences are not yet recorded.\n\nChannel identity (provider metadata):\n\n    " + identity + "\n";
      try {
        await replaceFile(join(contactsEntriesDir, file), profile, true);
        changed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      known.add(file);
    }
    if (changed) await refreshContacts();
  }

  async function readContactsIndex() {
    const index = await readFile(contactsIndexPath, "utf8").catch(() => "");
    return index.split(/\r?\n/).filter(line => line.startsWith("- [")).join("\n");
  }

  await refreshIndexes();
  if (pendingMemory.size) await stageRouterMemory([]);
  return {
    memoryDir, memoryEntriesDir, memoryIndexPath, contactsDir, contactsEntriesDir, contactsIndexPath,
    skillsDir, refreshIndexes, stageRouterMemory, readContactsIndex, observeContactSenders, readPrinciples: () => readPrinciples(principlesPath),
    readMemoryUsage: () => usage?.snapshot(),
    operatorPrinciples: openOperatorPrinciples(dataDir),
    session(role) {
      const router = role === "router";
      const contactOwner = router || role === "work";
      return {
        additionalDirectories: contactOwner ? [memoryDir, contactsDir] : [memoryDir],
        indexPaths: router ? [memoryIndexPath, contactsIndexPath] : [memoryIndexPath],
        guidance: [memoryReadGuidance, ...(router ? [memoryWriteGuidance, routerLearningGuidance, contactGuidance]
          : role === "work" ? [memoryWriteGuidance, leadLearningGuidance, contactGuidance] : [])].join("\n"),
        hooks: {
          ...(usage && { PostToolUse: [{ matcher: "^(Read|Grep)$", hooks: [async event => {
            if (event.hook_event_name === "PostToolUse") await usage.observe(memoryDir, event);
            return {};
          }] }] }),
          ...(router && {
            PreCompact: [{ hooks: [async () => {
              await stageRouterMemory([]);
              return {};
            }] }],
            SessionStart: [{ matcher: "compact", hooks: [async () => {
              await refreshIndexes().catch(() => console.error("Knowledge index refresh failed"));
              const index = await readContactsIndex();
              return index ? { hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: "Refreshed private contacts index. Use it directly instead of older lookup entries; do not reopen the index.\n" + index
              } } : {};
            }] }]
          }),
          PostToolBatch: [{ hooks: [async event => {
            if (event.hook_event_name !== "PostToolBatch") return {};
            const memoryChanged = new Set<string>();
            let contactsChanged = false;
            for (const call of event.tool_calls) {
              if (call.tool_name !== "Write" && call.tool_name !== "Edit") continue;
              const input = call.tool_input as { file_path?: unknown } | undefined;
              if (typeof input?.file_path !== "string") continue;
              const file = resolve(event.cwd, input.file_path);
              if (isEntry(memoryEntriesDir, file) || categoryEntry.test(memoryRelative(file))) memoryChanged.add(file);
              else if (contactOwner && isEntry(contactsEntriesDir, file)) contactsChanged = true;
            }
            const updates = await Promise.allSettled([
              ...(memoryChanged.size ? [refreshChangedMemory(memoryChanged)] : []),
              ...(contactsChanged ? [refreshContacts()] : [])
            ]);
            if (updates.some(update => update.status === "rejected")) console.error("Knowledge index refresh failed");
            return {};
          }] }]
        },
        plugins: [{ type: "local", path: plugin, skipMcpDiscovery: true }],
        skills: "all"
      };
    }
  };
}
