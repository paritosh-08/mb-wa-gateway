// Bots write Markdown. WhatsApp has its own markers: *bold*, ~strike~, no headings or named links.
// Backtick code is left exactly as written.
export function whatsappText(markdown: string) {
  const code: string[] = [];
  const held = markdown.replaceAll('\0', '').replace(/(`+)[\s\S]*?\1/g, span => `\0${code.push(span) - 1}\0`);
  return held
    .replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, (_, title: string) => `**${title.replace(/\*\*|__/g, '')}**`)
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s()]+)\)/g, (_, label: string, url: string) => label === url ? url : `${label} (${url})`)
    .replace(/(?<![\w*])\*{2,3}(?=[^\s*])(.+?)(?<=\S)\*{2,3}(?![\w*])/g, '*$1*')
    .replace(/(?<!\w)__(?=[^\s_])(.+?)(?<=\S)__(?!\w)/g, '*$1*')
    .replace(/(?<![\w~])~~(?=[^\s~])(.+?)(?<=\S)~~(?![\w~])/g, '~$1~')
    .replace(/\0(\d+)\0/g, (_, index: string) => code[Number(index)] ?? '');
}
