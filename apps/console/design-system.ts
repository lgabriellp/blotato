import { readFile, writeFile } from 'node:fs/promises'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: ['preview.tsx'],
  bundle: true,
  write: false,
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
})
const css = (await readFile('app/style.css', 'utf8')) + (await readFile('design-system.css', 'utf8'))
await writeFile(
  '../../docs/design-system.html',
  `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Blotato · Design system</title>
<style>${css}</style></head>
<body>
<a class="button primary console-return" href="/#console">← Back to console</a>
<div id="root"></div>
<script>if (location.protocol === 'file:') document.querySelector('.console-return').href = 'https://blotato.lgabriellp.com/#console'</script>
<script>${outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>
</body></html>\n`,
)
