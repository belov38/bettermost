// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/* eslint-disable no-console */

const fs = require('fs');
const fsPath = require('path');

// Xcode also builds directly, without Fastlane's replace_assets lane. Generate the
// same native resources from the merged catalogs for the app and its extensions.
function generateIOSStrings(language, translations) {
    const directory = fsPath.join('dist', 'ios', language + '.lproj');
    const permissions = [];
    const messages = [];
    const prefix = 'mobile.ios.plist.';
    for (const [key, text] of Object.entries(translations)) {
        if (!text) {
            continue;
        }
        if (key.startsWith(prefix)) {
            const permission = key.slice(prefix.length);
            const value = text.replaceAll('{applicationName}', 'Bettermost');
            permissions.push(`${permission} = ${JSON.stringify(value)};\n`);
        } else {
            messages.push(`${JSON.stringify(key)} = ${JSON.stringify(text)};\n`);
        }
    }

    fs.mkdirSync(directory, {recursive: true});
    fs.writeFileSync(fsPath.join(directory, 'InfoPlist.strings'), permissions.join(''));
    fs.writeFileSync(fsPath.join(directory, 'Localizable.strings'), messages.join(''));
}

// Takes the files in rootA/path, overwrites or merges them with the corresponding file in rootB/path, and places the
// resulting file in dest/path. JSON files that exist in both places are shallowly (TODO maybe deeply) merged and all
// other types of files are overwritten.
function leftMergeDirs(rootA, rootB, dest, path) {
    const pathA = rootA + path;
    const pathB = rootB + path;

    try {
        fs.mkdirSync(dest + path, {recursive: true});
    } catch (e) {
        if (e.code !== 'EEXIST') {
            console.error('Failed to create destination dir ' + dest + path);
            console.log(e);
            throw e;
        }
    }

    for (const file of fs.readdirSync(pathA)) {
        const filePathA = pathA + file;
        const filePathB = pathB + file;

        let stat;
        try {
            stat = fs.statSync(filePathA);
        } catch (e) {
            console.error('File ' + file + ' doesn\'t exist in ' + pathA);
            throw e;
        }

        if (stat.isDirectory()) {
            leftMergeDirs(rootA, rootB, dest, path + file + '/');
        } else {
            let fileA;
            try {
                fileA = fs.readFileSync(filePathA);
            } catch (e) {
                console.error('Failed to read ' + filePathA);
                throw e;
            }

            const outPath = dest + path + file;
            let fileB = null;
            try {
                fileB = fs.readFileSync(filePathB);
            } catch (e) {
                // do nothing
            }

            let output = fileB || fileA;
            if (fileB && file.endsWith('.json')) {
                console.log('Merging ' + filePathA + ' with ' + filePathB + ' into ' + outPath);
                output = JSON.stringify(Object.assign({}, JSON.parse(fileA), JSON.parse(fileB)));
            } else {
                console.log('Copying ' + (fileB ? filePathB : filePathA) + ' to ' + outPath);
            }

            fs.writeFileSync(outPath, output);
            if (path === 'i18n/' && (file === 'en.json' || file === 'ru.json')) {
                generateIOSStrings(fsPath.basename(file, '.json'), JSON.parse(output));
            }
        }
    }
}

const rmdir = (path) => {
    const list = fs.readdirSync(path);
    for (let i = 0; i < list.length; i++) {
        const filename = fsPath.join(path, list[i]);
        const stat = fs.statSync(filename);

        if (stat.isDirectory()) {
            rmdir(filename);
        } else {
            fs.unlinkSync(filename);
        }
    }
    fs.rmdirSync(path);
};

if (fs.existsSync('dist')) {
    rmdir('dist');
}

// Assumes dist/assets exists and is empty
leftMergeDirs('assets/base/', 'assets/override/', 'dist/assets/', '');
/* eslint-enable no-console */
