import { z } from "zod";
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const portablePart = (part: string) => !!part && part !== "." && part !== ".." &&
    !/[<>:"/\\|?*\u0000-\u001f]/.test(part) && !/[. ]$/.test(part) && !reserved.test(part);
// Folder identities are also directory and file names: letters and digits of any
// script plus `_` and `-`, starting with a letter or digit, in NFC, never a Windows
// device name. A character or episode name can therefore be the identity itself.
// Every module validates ids with these definitions, never with a local copy; this
// module stays free of Node built-ins so browser bundles can import it too.
export const folderIdPattern = "[\\p{L}\\p{N}][\\p{L}\\p{N}_-]*";
const folderIdRegExp = new RegExp("^" + folderIdPattern + "$", "u");
const folderIdText = (value: string) => folderIdRegExp.test(value) && value === value.normalize("NFC");
export const folderIdSchema = z.string().refine(folderIdText, "Expected a stable ID").refine(portablePart, "Unsafe identifier");
export const isFolderId = (value: unknown): value is string => typeof value === "string" && folderIdText(value) && portablePart(value);
export const folderPortablePart = portablePart;
/** Anchored path expression; `{id}` stands for one identity segment. */
export const folderIdPathRegExp = (template: string) => new RegExp("^" + template.replaceAll("{id}", folderIdPattern) + "$", "u");
