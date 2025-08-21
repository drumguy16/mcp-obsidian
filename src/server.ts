import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { diffWords } from "diff";
import matter from "gray-matter";
import { VaultIndex } from "./indexer.js";
import yaml from "yaml";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";

const VAULT_DIR = process.env.VAULT_DIR;
if (!VAULT_DIR) {
  console.error("VAULT_DIR is required in .env");
  process.exit(1);
}
const INDEX_GLOBS = (process.env.INDEX_GLOBS ?? "**/*.md").split(",");
const IGNORE_GLOBS = (process.env.IGNORE_GLOBS ?? ".obsidian/**,**/node_modules/**").split(",");

// path safety
const inVault = (p: string) => path.normalize(p).startsWith(path.normalize(VAULT_DIR + path.sep));
const safeJoin = (rel: string) => {
  const full = path.join(VAULT_DIR, rel);
  if (!inVault(full)) throw new Error("Path escapes VAULT_DIR");
  return full;
};

const index = new VaultIndex(VAULT_DIR, INDEX_GLOBS, IGNORE_GLOBS);
await index.buildInitial();
index.watch().catch(err => console.error("watch error", err));

const server = new McpServer({ name: "local-obsidian", version: "0.1.0" });

async function readFrontmatter(rel: string) {
    const full = safeJoin(rel);
    const raw = await fs.readFile(full, "utf8");
    const parsed = matter(raw);
    return { parsed, full };
  }
  
  async function writeFrontmatter(fullPath: string, parsed: matter.GrayMatterFile<string>) {
    const out = matter.stringify(parsed.content, parsed.data);
    await fs.writeFile(fullPath, out, "utf8");
  }

const encodeId = (rel: string) => encodeURIComponent(rel);      // keeps slashes safe in URI path
const decodeId = (id: string) => decodeURIComponent(id);


/** Search */
// server.registerTool(
//   "obsidian.search",
//   {
//     title: "Search Obsidian vault",
//     description: "Search your local Obsidian vault by keywords; returns top matches with context snippets.",
//     inputSchema: {
//       query: z.string(),
//     }
//   },
//   async ({ query }) => {
//     const results = index.search(query );
//     const lines = await Promise.all(results.map(async (r, i) => {
//       const content = await index.get(r.id);
//       // grab first 2 matching lines
//       const matches = content.split("\n").filter(l => l.toLowerCase().includes(query.toLowerCase())).slice(0, 2);
//       return `${i+1}. ${r.id} — ${matches.join(" / ")}`;
//     }));
//     return { content: [{ type: "text", text: lines.join("\n") || "No results." }] };
//   }
// );

server.registerTool(
    "obsidian.search",
    {
      title: "Search Obsidian vault (rich)",
      description: "Search with filters: path:<dir> tag:#tag +must -mustNot \"exact phrase\"",
      inputSchema: { query: z.string(), limit: z.number().int().min(1).max(20).optional() }
    },
    async ({ query, limit = 5 }) => {
      const parsed = parseQuery(query);
      // pre-filter by tag/path using index.list
      let candidates = await index.list({
        glob: parsed.path ? `${parsed.path.replace(/\/$/, "")}/**/*.md` : undefined,
        tag: parsed.tag
      });
  
      // search text among candidates
      const qstr = makeSearchString(parsed);
      const results = index.search(qstr); // broader, then filter
      const set = new Set(candidates);
      const filtered = results.filter(r => set.has(r.id)).slice(0, 5 * limit); // extra to allow minus filtering
  
      // load and score snippets; enforce minus terms
      const lowerMinus = parsed.minus.map(s => s.toLowerCase());
      const final: Array<{ id: string, score: number, snippet: string }> = [];
      for (const r of filtered) {
        const content = await index.get(r.id);
        const lc = content.toLowerCase();
        if (lowerMinus.some(m => lc.includes(m))) continue;
  
        // snippet: first 2 lines that match any term/exact/plus
        const probes = [...parsed.exact, ...parsed.plus, ...parsed.terms].filter(Boolean);
        const lines = content.split("\n");
        const hits = lines.filter(l => probes.some(t => l.toLowerCase().includes(t.toLowerCase()))).slice(0, 2);
        const snippet = hits.map(h => h.trim()).join(" ⏐ ");
        final.push({ id: r.id, score: (r.score ?? 1), snippet });
        if (final.length >= limit) break;
      }
  
        const blocks: any[] = [
            { type: "text", text: final.length ? "Top matches:" : "No results." }
          ];
          for (const f of final) {
            blocks.push({
              type: "resource_link",
              uri: `obsidian://note/${encodeId(f.id)}`,
              name: path.basename(f.id),
              mimeType: "text/markdown",
              description: f.snippet || undefined
            });
          }
          return { content: blocks };
          
    }
  );
  

function formatDate(d = new Date(), fmt = "YYYY-MM-DD") {
    // tiny formatter: supports YYYY, MM, DD
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return fmt.replace("YYYY", yyyy).replace("MM", mm).replace("DD", dd);
  }

  type ParsedQuery = { terms: string[]; exact: string[]; plus: string[]; minus: string[]; path?: string; tag?: string };
function parseQuery(q: string): ParsedQuery {
  const exact: string[] = [];
  q = q.replace(/"([^"]+)"/g, (_, m) => { exact.push(m); return ""; });

  const parts = q.split(/\s+/).filter(Boolean);
  const out: ParsedQuery = { terms: [], exact, plus: [], minus: [] };
  for (const p of parts) {
    if (p.startsWith("path:")) out.path = p.slice(5);
    else if (p.startsWith("tag:")) out.tag = p.slice(4).replace(/^#/, "");
    else if (p.startsWith("+")) out.plus.push(p.slice(1));
    else if (p.startsWith("-")) out.minus.push(p.slice(1));
    else out.terms.push(p);
  }
  return out;
}

function makeSearchString(p: ParsedQuery) {
  const toks = [
    ...p.terms,
    ...p.plus,
    ...p.exact.map(s => `"${s}"`)
  ];
  return toks.join(" ");
}

  

/** List notes */
server.registerTool(
  "obsidian.list",
  {
    title: "List notes",
    description: "List notes by optional glob or tag filter",
    inputSchema: { glob: z.string().optional(), tag: z.string().optional(), limit: z.number().optional() }
  },
  async ({ glob, tag, limit }) => {
    const list = await index.list({ glob, tag });
    const slice = (limit && limit > 0) ? list.slice(0, limit) : list;
    return { content: [{ type: "text", text: slice.join("\n") }] };
  }
);

/** Get note content */
server.registerTool(
  "obsidian.get",
  {
    title: "Get note",
    description: "Return full markdown for a note (path relative to VAULT_DIR).",
    inputSchema: { path: z.string() }
  },
  async ({ path: rel }) => {
    const full = safeJoin(rel);
    const text = await fs.readFile(full, "utf8");
    return { content: [{ type: "text", text }] };
  }
);

/** Append text */
server.registerTool(
  "obsidian.append",
  {
    title: "Append to note",
    description: "Append markdown to an existing note.",
    inputSchema: { path: z.string(), text: z.string() }
  },
  async ({ path: rel, text }) => {
    const full = safeJoin(rel);
    await fs.appendFile(full, `\n${text}\n`, "utf8");
    return { content: [{ type: "text", text: `Appended to ${rel}.` }] };
  }
);

/** Replace (safe) */
server.registerTool(
  "obsidian.replace",
  {
    title: "Replace content safely",
    description: "Replace the full content of a note. Creates a .bak and returns a unified-ish diff preview.",
    inputSchema: { path: z.string(), newContent: z.string() }
  },
  async ({ path: rel, newContent }) => {
    const full = safeJoin(rel);
    const old = await fs.readFile(full, "utf8");
    // backup
    await fs.writeFile(full + ".bak", old, "utf8");
    await fs.writeFile(full, newContent, "utf8");

    const diff = diffWords(old, newContent)
      .map(p => (p.added ? `+${p.value}` : p.removed ? `-${p.value}` : ` ${p.value}`))
      .join("");
    return { content: [{ type: "text", text: `Updated ${rel}\n\n--- DIFF (words) ---\n${diff.slice(0, 4000)}` }] };
  }
);

/** Create note with optional frontmatter */
server.registerTool(
  "obsidian.create",
  {
    title: "Create note",
    description: "Create a new markdown note. If frontmatter is provided, it will be serialized.",
    inputSchema: { path: z.string(), body: z.string().optional(), frontmatter: z.record(z.any()).optional(), overwrite: z.boolean().optional() }
  },
  async ({ path: rel, body = "", frontmatter, overwrite = false }) => {
    const full = safeJoin(rel);
    try {
      await fs.stat(full);
      if (!overwrite) throw new Error("File exists. Pass overwrite: true to replace.");
    } catch {}
    const content = frontmatter ? matter.stringify(body, frontmatter) : body;
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
    return { content: [{ type: "text", text: `Created ${rel}.` }] };
  }
);

/** Rename/move */
server.registerTool(
  "obsidian.rename",
  {
    title: "Rename/move note",
    description: "Rename or move a note within the VAULT_DIR.",
    inputSchema: { from: z.string(), to: z.string(), overwrite: z.boolean().optional() }
  },
  async ({ from, to, overwrite = false }) => {
    const src = safeJoin(from);
    const dst = safeJoin(to);
    if (!overwrite) {
      try { await fs.stat(dst); throw new Error("Destination exists. Set overwrite: true to replace."); } catch {}
    }
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.rename(src, dst);
    return { content: [{ type: "text", text: `Renamed ${from} → ${to}` }] };
  }
);

// Get entire frontmatter
server.registerTool(
    "obsidian.frontmatter.get",
    {
      title: "Get YAML frontmatter",
      description: "Returns the YAML frontmatter object for a note.",
      inputSchema: { path: z.string() }
    },
    async ({ path: rel }) => {
      const { parsed } = await readFrontmatter(rel);
      return { content: [{ type: "text", text: yaml.stringify(parsed.data ?? {}) }] };
    }
  );
  
  // Set/merge keys in frontmatter (non-destructive)
  server.registerTool(
    "obsidian.frontmatter.set",
    {
      title: "Set YAML frontmatter keys",
      description: "Merges provided keys into the note frontmatter (creates file if absent when createIfMissing=true).",
      inputSchema: {
        path: z.string(),
        data: z.record(z.any()),
        createIfMissing: z.boolean().optional()
      }
    },
    async ({ path: rel, data, createIfMissing = false }) => {
      const full = safeJoin(rel);
      let parsed: matter.GrayMatterFile<string>;
      try {
        const raw = await fs.readFile(full, "utf8");
        parsed = matter(raw);
      } catch (e) {
        if (!createIfMissing) throw new Error("File not found. Pass createIfMissing: true to create it.");
        parsed = matter("---\n---\n");
      }
      parsed.data = { ...(parsed.data ?? {}), ...data };
      await writeFrontmatter(full, parsed);
      return { content: [{ type: "text", text: `Frontmatter updated for ${rel}.` }] };
    }
  );
  
  // Add/remove a tag in frontmatter.tags (array)
  server.registerTool(
    "obsidian.frontmatter.tag",
    {
      title: "Modify tags",
      description: "Add or remove a tag from frontmatter.tags.",
      inputSchema: {
        path: z.string(),
        tag: z.string(),
        action: z.enum(["add", "remove"])
      }
    },
    async ({ path: rel, tag, action }) => {
      const { parsed, full } = await readFrontmatter(rel);
      const tags = Array.isArray(parsed.data?.tags) ? parsed.data!.tags.map(String) : [];
      const t = tag.replace(/^#/, "");
      const next =
        action === "add" ? Array.from(new Set([...tags, t])) : tags.filter(x => x !== t);
      parsed.data = { ...(parsed.data ?? {}), tags: next };
      await writeFrontmatter(full, parsed);
      return { content: [{ type: "text", text: `Tags now: ${next.join(", ") || "(none)"}` }] };
    }
  );

  // Create or open today’s daily note, optionally seed with a template file
server.registerTool(
    "obsidian.dailyNote",
    {
      title: "Daily note",
      description: "Create (if missing) and return today’s daily note, optionally using a template.",
      inputSchema: {
        template: z.string().optional(), // relative to TEMPLATES_DIR, e.g., "daily.md"
        frontmatter: z.record(z.any()).optional()
      }
    },
    async ({ template, frontmatter }) => {
      const dir = process.env.DAILY_DIR || "Daily";
      const fmt = process.env.DAILY_FORMAT || "YYYY-MM-DD";
      const fileRel = path.join(dir, `${formatDate(new Date(), fmt)}.md`);
      const full = safeJoin(fileRel);
  
      try {
        await fs.stat(full);
        // exists -> just return its content
        const content = await fs.readFile(full, "utf8");
        return { content: [{ type: "text", text: content }] };
      } catch {}
  
      // seed from template if provided
      let body = `# ${formatDate(new Date(), fmt)}\n\n`;
      if (template) {
        const tRel = path.join(process.env.TEMPLATES_DIR || "_templates", template);
        const tFull = safeJoin(tRel);
        try {
          body = await fs.readFile(tFull, "utf8");
        } catch {
          // template missing, keep default body
        }
      }
      // frontmatter merge if provided
      const content = frontmatter ? matter.stringify(body, frontmatter) : body;
  
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, content, "utf8");
      return { content: [{ type: "text", text: content }] };
    }
  );
  
  // Generic: create note from a template file (with variables)
  server.registerTool(
    "obsidian.createFromTemplate",
    {
      title: "Create from template",
      description: "Create a new note from a template file. Supports {{date}} and {{title}} tokens.",
      inputSchema: {
        outputPath: z.string(),
        templatePath: z.string(), // relative to TEMPLATES_DIR
        title: z.string().optional(),
        frontmatter: z.record(z.any()).optional(),
        overwrite: z.boolean().optional()
      }
    },
    async ({ outputPath, templatePath, title, frontmatter, overwrite = false }) => {
      const outFull = safeJoin(outputPath);
      try {
        await fs.stat(outFull);
        if (!overwrite) throw new Error("File exists. Pass overwrite: true to replace.");
      } catch {}
  
      const tRel = path.join(process.env.TEMPLATES_DIR || "_templates", templatePath);
      const tFull = safeJoin(tRel);
      let tpl = await fs.readFile(tFull, "utf8");
  
      tpl = tpl
        .replaceAll(/\{\{date\}\}/g, formatDate(new Date()))
        .replaceAll(/\{\{title\}\}/g, title ?? path.basename(outputPath, ".md"));
  
      const content = frontmatter ? matter.stringify(tpl, frontmatter) : tpl;
  
      await fs.mkdir(path.dirname(outFull), { recursive: true });
      await fs.writeFile(outFull, content, "utf8");
      return { content: [{ type: "text", text: `Created ${outputPath}.` }] };
    }
  );

  server.registerResource(
    "obsidian-note",
    new ResourceTemplate("obsidian://note/{id}", {
      // Let clients list all notes without loading content
      list: async () => {
        const rels = await index.list({});
        // Build lightweight descriptors (title from frontmatter if available)
        const resources = await Promise.all(
          rels.map(async (rel) => {
            const full = index.vaultPath(rel);
            let title = path.basename(rel, ".md");
            try {
              const raw = await fs.readFile(full, "utf8");
              const parsed = matter(raw);
              if (parsed.data?.title) title = String(parsed.data.title);
            } catch {}
            let lastModified: string | undefined;
            try {
              const st = await fs.stat(full);
              lastModified = st.mtime.toISOString();
            } catch {}
            return {
              uri: `obsidian://note/${encodeId(rel)}`,
              name: path.basename(rel),
              title,
              description: rel,
              mimeType: "text/markdown",
              annotations: { lastModified, audience: ["assistant"], priority: 0.6 }
            };
          })
        );
        return { resources };
      },
      // (Optional) simple autocompletion for the {id} variable
      complete: {
        id: async (value: string) => {
          const rels = await index.list({});
          const matches = rels.filter(r => r.toLowerCase().includes(value.toLowerCase())).slice(0, 20);
          return matches.map(encodeId);
        }
      }
    }),
    {
      title: "Obsidian Notes",
      description: "Markdown notes from your local Obsidian vault"
    },
    // read handler: return full markdown contents
    async (uri, { id }) => {
      const rel = decodeId(String(id));
      const full = index.vaultPath(rel);
      const text = await fs.readFile(full, "utf8");
      return {
        contents: [{
          uri: uri.href,
          name: path.basename(rel),
          mimeType: "text/markdown",
          text,
          annotations: { audience: ["assistant"], priority: 0.9 }
        }]
      };
    }
  );
  
  
  

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("local-obsidian MCP server ready.");
