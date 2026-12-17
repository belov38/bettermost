// Run with node tools/skins/generate.mjs [--check]. Each app builds in isolation.
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (file) => readFileSync(resolve(root, file), 'utf8');
const source = JSON.parse(read('tools/skins/skins.json'));
const colors = {};
const webStyles = {};
const mobileStyles = {};
const web = 'webapp/channels/src/packages/mattermost-redux/src/constants';
const mobile = 'mobile/app/constants';
for (const [id, family] of Object.entries(source)) {
    if (!/^[a-z][a-z0-9]{0,31}$/.test(id) || family.name.toLowerCase() !== id) {
        throw new Error('Invalid skin id ' + id);
    }
    for (const mode of ['light', 'dark']) {
        const {palette, style} = family[mode];
        const type = family.name + (mode === 'light' ? 'Light' : 'Dark');
        const key = id + mode;
        if (!Object.entries(palette).every(([k, v]) => k === 'codeTheme' || /^#[a-f0-9]{6}$/i.test(v))) {
            throw new Error('Invalid color in ' + type);
        }
        colors[key] = {type, ...palette};
        webStyles[key] = {...family.style, ...style};
        mobileStyles[key] = {...family.style, ...family.mobileStyle, ...style};
    }
}
function emit(file, data) {
    if (process.argv.includes('--check')) {
        if (read(file) !== data) {
            throw new Error('Run node tools/skins/generate.mjs to refresh ' + file);
        }
    } else {
        writeFileSync(resolve(root, file), data);
    }
}
for (const [dir, styles] of [[web, webStyles], [mobile, mobileStyles]]) {
    emit(dir + '/chat_skins.json', JSON.stringify(colors, null, 4) + '\n');
    emit(dir + '/skin_styles.json', JSON.stringify(styles, null, 4) + '\n');
}
emit(mobile + '/skin_engine.ts', read(web + '/skin_engine.ts'));
