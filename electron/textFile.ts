// electron/textFile.ts — text a person may have edited.
//
// Windows PowerShell 5 (Set-Content -Encoding UTF8, Out-File) and some
// editors start a UTF-8 file with a byte order mark. JSON.parse and the TOML
// parser both refuse it, so an app-config.json saved that way was taken for
// a damaged file and set aside, and every setting went back to its default.
// Every file the app parses that a person may have edited (settings, queue,
// profiles, workflows, filters, the update policy) goes through stripBom.

/** The text without a leading UTF-8 byte order mark. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
