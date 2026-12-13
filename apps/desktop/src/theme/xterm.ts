import type { ITheme } from "@xterm/xterm";

/**
 * Builds the xterm.js theme from the CSS variables in tokens.css, so colors stay defined in
 * exactly one place (and follow packages/design once it replaces tokens.css).
 */
export function readTerminalTheme(el: Element = document.documentElement): {
  theme: ITheme;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
} {
  const css = getComputedStyle(el);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const ansi = (name: string) => v(`--ansi-${name}`) || undefined;
  return {
    theme: {
      background: v("--term-background"),
      foreground: v("--term-foreground"),
      cursor: v("--term-cursor"),
      cursorAccent: v("--term-background"),
      selectionBackground: v("--term-selection"),
      black: ansi("black"),
      red: ansi("red"),
      green: ansi("green"),
      yellow: ansi("yellow"),
      blue: ansi("blue"),
      magenta: ansi("magenta"),
      cyan: ansi("cyan"),
      white: ansi("white"),
      brightBlack: ansi("bright-black"),
      brightRed: ansi("red"),
      brightGreen: ansi("green"),
      brightYellow: ansi("yellow"),
      brightBlue: ansi("blue"),
      brightMagenta: ansi("magenta"),
      brightCyan: ansi("cyan"),
      brightWhite: ansi("bright-white"),
    },
    fontFamily: v("--font-code"),
    fontSize: Number.parseFloat(v("--term-font-size")) || 13,
    lineHeight: Number.parseFloat(v("--term-line-height")) || 1.2,
  };
}
