import { MODRINTH_API_BASE, MODRINTH_PROJECT_ID } from "@smc/shared/constants";

export interface ModrinthProject {
  id: string;
  slug: string;
  title: string;
  description?: string;
  icon_url?: string | null;
}

export interface ModrinthVersion {
  id: string;
  project_id: string;
  version_number: string;
  dependencies?: {
    project_id?: string | null;
    version_id?: string | null;
    dependency_type?: string;
    file_name?: string | null;
  }[];
}

/** Everything the mods board needs to explain the pack comparison it renders. */
export interface PackSnapshot {
  version: string;
  /** Slugs resolved from the pack's embedded dependencies. */
  slugs: string[];
  /** Bundled jars (no project id) identified from their file name, verified against Modrinth. */
  bundledMatches: { jar: string; slug: string }[];
  /** Bundled jars that could not be identified, so the comparison is incomplete. */
  unmatchable: string[];
  /** Ids Modrinth rejected even when isolated, so the comparison is incomplete. */
  failures: string[];
  /** Ids Modrinth accepted the request for but did not return - the comparison is incomplete. */
  unresolved: string[];
  /** Number of embedded dependencies the published version declares. */
  dependencyCount: number;
  /** True when every declared dependency was identified, so staleness can be trusted. */
  complete: boolean;
}

const USER_AGENT = "SMCSite/cms-mods";

/** Modrinth accepts at most 100 project refs per `/projects` call. */
const PROJECTS_PER_REQUEST = 100;

type HttpFailure = Error & { status?: number };

export const isProjectRef = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** Turn a failed response into an Error naming the request, its status, and a bounded body snippet. */
export const httpFailure = async (res: Response, request: string): Promise<HttpFailure> => {
  const body = await res.text().catch(() => "");
  const detail = body.replace(/\s+/g, " ").trim().slice(0, 160);
  const status = res.statusText ? `${res.status} ${res.statusText}` : `${res.status}`;
  const message = `${request} -> ${status}${detail ? ` - ${detail}` : ""}`;
  return Object.assign(new Error(message), { status: res.status });
};

const requestProjects = async (refs: string[]): Promise<ModrinthProject[]> => {
  const res = await fetch(`${MODRINTH_API_BASE}/projects?ids=${encodeURIComponent(JSON.stringify(refs))}`, {
    headers: { "User-Agent": USER_AGENT },
  });
  if (!res.ok) throw await httpFailure(res, `GET /projects (${refs.length} ids)`);
  const body = (await res.json()) as unknown;
  if (!Array.isArray(body)) throw new Error("Unexpected /projects response (expected an array)");
  return body as ModrinthProject[];
};

/**
 * Batch lookup that never drops refs silently.
 *
 * Two failure modes are tracked separately: a 4xx rejects the whole request (one bad ref poisons the
 * batch), so the batch is bisected until the offender is isolated and named; and Modrinth answers 200
 * while omitting refs it does not know, so every requested ref is matched against what came back.
 * Transport errors and 5xx are not bisectable - they reject the lookup so the caller surfaces a real
 * error instead of an empty result.
 */
export const lookupProjects = async (
  refs: string[]
): Promise<{ projects: ModrinthProject[]; failures: string[]; unresolved: string[] }> => {
  const projects: ModrinthProject[] = [];
  const failures: string[] = [];
  const unresolved: string[] = [];
  const pending: string[][] = [];
  for (let i = 0; i < refs.length; i += PROJECTS_PER_REQUEST) pending.push(refs.slice(i, i + PROJECTS_PER_REQUEST));

  while (pending.length > 0) {
    const batch = pending.shift()!;
    let found: ModrinthProject[];
    try {
      found = await requestProjects(batch);
    } catch (err) {
      const failure = err as HttpFailure;
      const status = failure.status ?? 0;
      const rejectable = status >= 400 && status < 500;
      if (rejectable && batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        pending.unshift(batch.slice(mid), batch.slice(0, mid));
        continue;
      }
      if (rejectable) {
        failures.push(`${batch[0]}: ${failure.message}`);
        continue;
      }
      throw failure;
    }

    projects.push(...found);
    const matched = new Set<string>();
    for (const p of found) {
      if (isProjectRef(p?.id)) matched.add(p.id);
      if (isProjectRef(p?.slug)) matched.add(p.slug);
    }
    for (const ref of batch) if (!matched.has(ref)) unresolved.push(ref);
  }

  return { projects, failures, unresolved };
};

export const projectsBySlug = (projects: ModrinthProject[]): Map<string, ModrinthProject> => {
  const out = new Map<string, ModrinthProject>();
  for (const p of projects) if (isProjectRef(p?.slug)) out.set(p.slug, p);
  return out;
};

export const fetchProjects = async (slugs: string[]): Promise<Map<string, ModrinthProject>> => {
  const refs = [...new Set(slugs.filter(isProjectRef))];
  if (refs.length === 0) return new Map();
  const { projects } = await lookupProjects(refs);
  return projectsBySlug(projects);
};

export const searchProjects = async (query: string): Promise<ModrinthProject[]> => {
  const params = new URLSearchParams({
    query,
    facets: JSON.stringify([["project_type:mod"]]),
    limit: "10",
  });
  const res = await fetch(`${MODRINTH_API_BASE}/search?${params}`, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) return [];
  const body = (await res.json()) as { hits?: ModrinthProject[] };
  return Array.isArray(body.hits) ? body.hits : [];
};

/** Loader/artifact suffixes a jar name appends after the mod name. */
const LOADER_SUFFIXES = new Set(["fabric", "forge", "neoforge", "quilt", "common", "client", "server"]);

/**
 * Slugs a jar file name plausibly maps to, most specific first:
 * `lithium-fabric-0.26.0+mc26.3.jar` -> `["lithium-fabric", "lithium"]`.
 * Version/build segments end the name, and only loader suffixes are ever stripped, so
 * `better-block-entities-2.0.0.jar` never degrades into `better`.
 */
export const slugCandidates = (fileName: string): string[] => {
  const segments = fileName
    .replace(/\.jar$/i, "")
    .trim()
    .toLowerCase()
    .split(/[-_\s]+/)
    .filter(Boolean);

  const nameParts: string[] = [];
  for (const segment of segments) {
    if (/^(v?\d|mc\d)/i.test(segment) || segment.includes("+")) break;
    nameParts.push(segment);
  }
  if (nameParts.length === 0) return [];

  const candidates = [nameParts.join("-")];
  while (nameParts.length > 1 && LOADER_SUFFIXES.has(nameParts[nameParts.length - 1]!)) {
    nameParts.pop();
    candidates.push(nameParts.join("-"));
  }
  return candidates;
};

/** Best-effort verification of jar-name candidates; unresolved names are simply not returned. */
const verifySlugs = async (candidates: string[]): Promise<Set<string>> => {
  const unique = [...new Set(candidates.filter(isProjectRef))];
  if (unique.length === 0) return new Set();
  try {
    const { projects } = await lookupProjects(unique);
    return new Set(projects.map((p) => p.slug).filter(isProjectRef));
  } catch {
    return new Set();
  }
};

/** Read the published modpack version and resolve its embedded dependencies to slugs. */
export const fetchPack = async (projectId: string = MODRINTH_PROJECT_ID): Promise<PackSnapshot> => {
  const projectRes = await fetch(`${MODRINTH_API_BASE}/project/${projectId}`, {
    headers: { "User-Agent": USER_AGENT },
  });
  if (!projectRes.ok) throw await httpFailure(projectRes, `GET /project/${projectId}`);
  const project = (await projectRes.json()) as { versions?: unknown };
  const versions = Array.isArray(project.versions) ? project.versions.filter(isProjectRef) : [];
  if (versions.length === 0) throw new Error("Modpack has no published versions");

  const versionId = versions[versions.length - 1]!;
  const versionRes = await fetch(`${MODRINTH_API_BASE}/version/${versionId}`, {
    headers: { "User-Agent": USER_AGENT },
  });
  if (!versionRes.ok) throw await httpFailure(versionRes, `GET /version/${versionId}`);
  const version = (await versionRes.json()) as ModrinthVersion;

  const embedded = (Array.isArray(version.dependencies) ? version.dependencies : []).filter(
    (d) => d.dependency_type === "embedded"
  );

  // A dependency without a project id cannot be looked up directly. Modrinth leaves those in the
  // pack when a build ships a jar it does not host (3.4.1 declares `project_id: null` for
  // lithium-fabric-0.26.0+mc26.3.jar). Sending the null makes Modrinth reject the whole batch
  // ("invalid type: null, expected a str"), so identify such jars by file name instead - verified
  // against Modrinth, never assumed - and only report the ones that stay unidentified.
  const bundled = embedded.filter((d) => !isProjectRef(d.project_id));
  const jarNames = bundled.map((d) => d.file_name?.trim() || "");
  const verified = await verifySlugs(jarNames.flatMap(slugCandidates));

  const bundledMatches: { jar: string; slug: string }[] = [];
  const unmatchable: string[] = [];
  for (const jar of jarNames) {
    // Longest candidate that Modrinth actually knows wins, so `sodium-extra-…` never becomes `sodium`.
    const slug = slugCandidates(jar).find((candidate) => verified.has(candidate));
    if (slug) bundledMatches.push({ jar: jar || "(unnamed dependency)", slug });
    else unmatchable.push(jar || "(unnamed dependency)");
  }

  const refs = [...new Set(embedded.map((d) => d.project_id).filter(isProjectRef))];
  const { projects, failures, unresolved } = await lookupProjects(refs);

  const slugs = new Set(projects.map((p) => p.slug).filter(isProjectRef));
  for (const { slug } of bundledMatches) slugs.add(slug);

  return {
    version: version.version_number || versionId,
    slugs: [...slugs],
    bundledMatches,
    unmatchable,
    failures,
    unresolved,
    dependencyCount: embedded.length,
    complete: failures.length === 0 && unresolved.length === 0 && unmatchable.length === 0,
  };
};
