// Language of Twigline's own text (twigline.language). Kept apart from vscode so it can be tested without VS Code.

export type UiLanguage = 'ja' | 'en';

/** twigline.language: "ja" and "en" choose the language; anything else ("auto") follows VS Code's display language */
export function resolveUiLanguage(setting: unknown, vscodeLanguage: string): UiLanguage {
  if (setting === 'ja' || setting === 'en') return setting;
  return vscodeLanguage.toLowerCase().startsWith('ja') ? 'ja' : 'en';
}

/**
 * Same as vscode.l10n.t for the host's strings: the English text is the key, the Japanese is looked up in l10n/bundle.l10n.ja.json,
 * and {0} {1} ... are replaced by the arguments. vscode.l10n.t follows only VS Code's display language, so Twigline translates itself.
 */
export function translate(lang: UiLanguage, bundle: Readonly<Record<string, string>>, message: string, args: readonly (string | number | boolean)[]): string {
  const template = lang === 'ja' ? (bundle[message] ?? message) : message;
  return template.replace(/\{(\d+)\}/g, (m, i: string) => (Number(i) < args.length ? String(args[Number(i)]) : m));
}
