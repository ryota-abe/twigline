import * as vscode from 'vscode';
import ja from '../../l10n/bundle.l10n.ja.json';
import { resolveUiLanguage, translate, type UiLanguage } from '../util/uiLanguage';

/** The language of Twigline's own text: twigline.language, or VS Code's display language when it is "auto" */
export function uiLanguage(): UiLanguage {
  return resolveUiLanguage(vscode.workspace.getConfiguration('twigline', null).get<string>('language', 'auto'), vscode.env.language);
}

/** Translate a host string into the language of twigline.language (use in place of vscode.l10n.t) */
export function t(message: string, ...args: (string | number | boolean)[]): string {
  return translate(uiLanguage(), ja, message, args);
}
