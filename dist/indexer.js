import fg from "fast-glob";
import chokidar from "chokidar";
import fs from "node:fs/promises";
import path from "node:path";
import matter from "gray-matter";
import MiniSearch from "minisearch";
export class VaultIndex {
    vaultDir;
    include;
    ignore;
    mini = new MiniSearch({
        fields: ["title", "tags", "headings", "body"],
        storeFields: ["id", "title", "tags", "headings"],
        searchOptions: { boost: { title: 4, headings: 2, tags: 3, body: 1 }, fuzzy: 0.2 }
    });
    constructor(vaultDir, include, ignore) {
        this.vaultDir = vaultDir;
        this.include = include;
        this.ignore = ignore;
    }
    rel(p) { return path.relative(this.vaultDir, p); }
    abs(rel) { return path.join(this.vaultDir, rel); }
    async buildInitial() {
        const entries = await fg(this.include, { cwd: this.vaultDir, ignore: this.ignore, dot: false });
        const docs = [];
        for (const rel of entries) {
            const doc = await this.readDoc(rel).catch(() => null);
            if (doc)
                docs.push(doc);
        }
        this.mini.addAll(docs);
    }
    async watch() {
        const w = chokidar.watch(this.include, {
            cwd: this.vaultDir,
            ignored: this.ignore,
            ignoreInitial: true
        });
        w.on("add", async (rel) => {
            const doc = await this.readDoc(rel).catch(() => null);
            if (doc)
                this.mini.add(doc);
        });
        w.on("change", async (rel) => {
            const doc = await this.readDoc(rel).catch(() => null);
            if (doc)
                this.mini.replace(doc);
        });
        w.on("unlink", rel => this.mini.discard(this.rel(this.abs(rel))));
    }
    async readDoc(rel) {
        const full = this.abs(rel);
        const raw = await fs.readFile(full, "utf8");
        const { data, content } = matter(raw);
        const title = data.title || path.basename(rel, ".md");
        const tags = Array.isArray(data.tags) ? data.tags.map(String) : [];
        const headings = Array.from(content.matchAll(/^#{1,6}\s+(.+)$/gm)).map(m => m[1].trim());
        return { id: rel, title, tags, headings, body: content };
    }
    search(q) {
        return this.mini.search(q, { prefix: true, combineWith: "AND" });
    }
    async get(rel) {
        const full = this.abs(rel);
        return fs.readFile(full, "utf8");
    }
    async list(filter) {
        let entries = await fg(this.include, { cwd: this.vaultDir, ignore: this.ignore, dot: false });
        if (filter?.glob) {
            const subset = await fg(filter.glob, { cwd: this.vaultDir, dot: false });
            const set = new Set(subset);
            entries = entries.filter(e => set.has(e));
        }
        if (filter?.tag) {
            // simple tag filter: search by tag term
            const byTag = this.search(`#${filter.tag}`).map(r => r.id);
            const set = new Set(byTag);
            entries = entries.filter(e => set.has(e));
        }
        return entries;
    }
    vaultPath(rel) { return this.abs(rel); }
}
