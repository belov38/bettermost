// electron-builder custom Windows signer (win.signtoolOptions.sign): Authenticode via
// Azure Trusted Signing (signtool + Azure.CodeSigning.Dlib, auth through Azure CLI).
// WIN_SIGN_KIT: folder with azure-cli\, dotnet\ and artifact-signing\bin\x64\ (the dlib), or
// WIN_SIGN_DLIB: the dlib itself, with az and .NET already on PATH (GitHub Actions);
// WIN_SIGN_METADATA: the dlib's metadata.json (endpoint, account, certificate profile).
const {execFileSync} = require('child_process');
const fs = require('fs');
const path = require('path');

const kit = process.env.WIN_SIGN_KIT;
const metadata = process.env.WIN_SIGN_METADATA;

// The newest x64 signtool of the installed Windows SDKs, unless SIGNTOOL says otherwise.
function findSigntool() {
    if (process.env.SIGNTOOL) {
        return process.env.SIGNTOOL;
    }
    const bin = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
    const versions = fs.existsSync(bin) ? fs.readdirSync(bin).filter((d) => (/^10\.\d+\.\d+\.\d+$/).test(d)) : [];
    versions.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
    for (const v of versions.reverse()) {
        const exe = path.join(bin, v, 'x64', 'signtool.exe');
        if (fs.existsSync(exe)) {
            return exe;
        }
    }
    throw new Error(`signtool.exe not found under ${bin}; set SIGNTOOL`);
}

exports.default = async function sign(config) {
    // Called once per hash algorithm; Trusted Signing does SHA-256 only.
    if (config.hash && config.hash !== 'sha256') {
        return;
    }
    if (!(kit || process.env.WIN_SIGN_DLIB) || !metadata) {
        throw new Error('WIN_SIGN_METADATA and one of WIN_SIGN_KIT or WIN_SIGN_DLIB must be set');
    }
    const env = kit ? {
        ...process.env,
        PATH: `${path.join(kit, 'azure-cli', 'bin')};${path.join(kit, 'dotnet')};${process.env.PATH}`,
        DOTNET_ROOT: path.join(kit, 'dotnet'),
        DOTNET_ROOT_X64: path.join(kit, 'dotnet'),
    } : process.env;
    const signtool = findSigntool();
    const dlib = process.env.WIN_SIGN_DLIB || path.join(kit, 'artifact-signing', 'bin', 'x64', 'Azure.CodeSigning.Dlib.dll');
    for (let attempt = 1; ; attempt++) {
        try {
            execFileSync(signtool, ['sign', '/fd', 'SHA256', '/tr', 'http://timestamp.acs.microsoft.com', '/td', 'SHA256',
                '/dlib', dlib, '/dmdf', metadata, config.path], {env, stdio: 'inherit'});
            break;
        } catch (e) {
            if (attempt >= 3) {
                throw e;
            }
            await new Promise((r) => setTimeout(r, 5000 * attempt));
        }
    }
    execFileSync(signtool, ['verify', '/pa', config.path], {stdio: 'inherit'});
};
