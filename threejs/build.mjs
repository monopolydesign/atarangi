import * as esbuild from 'esbuild'
import fs from 'fs'
const r = await esbuild.build({ entryPoints: ['src/main.js'], bundle: true, format: 'esm', minify: true, write: false, target: 'es2022', legalComments: 'none', loader: { '.glsl': 'text', '.frag': 'text', '.vert': 'text' } })
const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
const html = fs.readFileSync('src/index.html', 'utf8').replace('/*__APP__*/', () => js)
fs.writeFileSync('index.html', html)
console.log('bytes', html.length)
