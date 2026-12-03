// electron-builder custom Windows signer (win.signtoolOptions.sign): Authenticode via
// Azure Trusted Signing (signtool + Azure.CodeSigning.Dlib, auth through Azure CLI).
// WIN_SIGN_KIT: folder with azure-cli\, dotnet\ and artifact-signing\bin\x64\ (the dlib);
// WIN_SIGN_METADATA: the dlib's metadata.json (endpoint, account, certificate profile).
const {execFileSync} = require('child_process');
const path = require('path');

const kit = process.env.WIN_SIGN_KIT;
const metadata = process.env.WIN_SIGN_METADATA;
const signtool = process.env.SIGNTOOL || 'C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64\\signtool.exe';

exports.default = async function sign(config) {
    // Called once per hash algorithm; Trusted Signing does SHA-256 only.
    if (config.hash && config.hash !== 'sha256') {
        return;
    }
    if (!kit || !metadata) {
        throw new Error('WIN_SIGN_KIT and WIN_SIGN_METADATA must be set');
    }
    const env = {
        ...process.env,
        PATH: `${path.join(kit, 'azure-cli', 'bin')};${path.join(kit, 'dotnet')};${process.env.PATH}`,
        DOTNET_ROOT: path.join(kit, 'dotnet'),
        DOTNET_ROOT_X64: path.join(kit, 'dotnet'),
    };
    const dlib = path.join(kit, 'artifact-signing', 'bin', 'x64', 'Azure.CodeSigning.Dlib.dll');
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
