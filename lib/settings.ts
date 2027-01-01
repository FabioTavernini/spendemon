import { randomUUID } from "node:crypto";
import { access, readFile, rename, rm, writeFile } from "node:fs/promises";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export * from "@/lib/settings-config";

const SETTINGS_FILE =
  process.env.SETTINGS_FILE_PATH || path.join(process.cwd(), "settings.yaml");
const SETTINGS_EXAMPLE_FILE =
  process.env.SETTINGS_EXAMPLE_FILE_PATH ||
  path.join(process.cwd(), "settings-example.yaml");
const DEPRECATED_TOP_LEVEL_SECTIONS = ["HA"];
const FALLBACK_DEFAULT_SETTINGS = `clusters:
  - name: cluster-1
    prometheusUrl: http://localhost:9090
  - name: cluster-2
    prometheusUrl: http://localhost:9090

costs:
  cpuCore: 0
  memoryGb: 0
  storageGb: 0

oidc:
  enabled: false
  issuer: ''
  clientId: ''
  clientSecret: ''
  adminGroup: admin
  viewerGroup: viewer
  debug: false
  extraScopes: ''

sharednamespaces:
`;

function getIndentation(line: string): number {
  return line.length - line.trimStart().length;
}

function findTopLevelSectionIndex(
  lines: string[],
  sectionName: string,
): number {
  return lines.findIndex((line) => line.trim() === `${sectionName}:`);
}

function findTopLevelSectionEndIndex(
  lines: string[],
  sectionIndex: number,
): number {
  let sectionEnd = lines.length;

  for (let index = sectionIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    if (getIndentation(line) === 0) {
      sectionEnd = index;
      break;
    }
  }

  return sectionEnd;
}

function removeTopLevelSection(content: string, sectionName: string): string {
  const normalizedContent = content.replace(/\r\n/g, "\n");
  const lines = normalizedContent.split("\n");
  const sectionIndex = findTopLevelSectionIndex(lines, sectionName);

  if (sectionIndex === -1) {
    return normalizedContent;
  }

  const updatedLines = [
    ...lines.slice(0, sectionIndex),
    ...lines.slice(findTopLevelSectionEndIndex(lines, sectionIndex)),
  ];
  const updatedContent = updatedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  return updatedContent ? `${updatedContent}\n` : "";
}

function normalizeSettingsContent(content: string): string {
  return DEPRECATED_TOP_LEVEL_SECTIONS.reduce(
    (currentContent, sectionName) =>
      removeTopLevelSection(currentContent, sectionName),
    content,
  );
}

async function readDefaultSettings(): Promise<string> {
  try {
    return normalizeSettingsContent(
      await readFile(SETTINGS_EXAMPLE_FILE, "utf8"),
    );
  } catch {
    return FALLBACK_DEFAULT_SETTINGS;
  }
}

function readDefaultSettingsSync(): string {
  if (existsSync(SETTINGS_EXAMPLE_FILE)) {
    return normalizeSettingsContent(readFileSync(SETTINGS_EXAMPLE_FILE, "utf8"));
  }

  return FALLBACK_DEFAULT_SETTINGS;
}

// The settings file is typically a read-only ConfigMap mount, so writes are best-effort.
async function tryWriteFile(content: string): Promise<void> {
  try {
    await writeFile(SETTINGS_FILE, content, "utf8");
  } catch {
    // Read-only filesystem: fall through and use the content in memory.
  }
}

function tryWriteFileSync(content: string): void {
  try {
    writeFileSync(SETTINGS_FILE, content, "utf8");
  } catch {
    // Read-only filesystem: fall through and use the content in memory.
  }
}

// Create the file under a temporary name and rename it into place, so concurrent
// requests never read a file that is still being written.
function temporarySettingsPath(): string {
  return `${SETTINGS_FILE}.${randomUUID()}.tmp`;
}

async function tryCreateFile(content: string): Promise<void> {
  const temporaryPath = temporarySettingsPath();

  try {
    await writeFile(temporaryPath, content, "utf8");
    await rename(temporaryPath, SETTINGS_FILE);
  } catch {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}

function tryCreateFileSync(content: string): void {
  const temporaryPath = temporarySettingsPath();

  try {
    writeFileSync(temporaryPath, content, "utf8");
    renameSync(temporaryPath, SETTINGS_FILE);
  } catch {
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      // Read-only filesystem: there is nothing to clean up.
    }
  }
}

export async function ensureSettingsFile(): Promise<void> {
  try {
    await access(SETTINGS_FILE);
  } catch {
    await tryCreateFile(await readDefaultSettings());
  }
}

export async function readSettingsFile(): Promise<string> {
  await ensureSettingsFile();
  const content = await readFile(SETTINGS_FILE, "utf8");
  const normalizedContent = normalizeSettingsContent(content);

  if (normalizedContent !== content) {
    await tryWriteFile(normalizedContent);
  }

  return normalizedContent;
}

export function ensureSettingsFileSync(): void {
  if (!existsSync(SETTINGS_FILE)) {
    tryCreateFileSync(readDefaultSettingsSync());
  }
}

export function readSettingsFileSync(): string {
  ensureSettingsFileSync();
  const content = readFileSync(SETTINGS_FILE, "utf8");
  const normalizedContent = normalizeSettingsContent(content);

  if (normalizedContent !== content) {
    tryWriteFileSync(normalizedContent);
  }

  return normalizedContent;
}

export function getSettingsFilePath(): string {
  return SETTINGS_FILE;
}
