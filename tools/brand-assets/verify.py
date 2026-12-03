#!/usr/bin/env python3
"""Check dimensions, platform color and alpha requirements for brand artwork."""

import json
import re
import struct
from pathlib import Path

from PIL import Image

from generate import ANDROID, APPEXT, DESKTOP, IOS, RELEASE, ROOT, SIZES, STORE, WEB, centered, mark, render, svg


def require(condition, path, detail):
    if not condition:
        raise ValueError(f'{path}: {detail}')


def png(path, dimensions, mode):
    image = Image.open(ROOT / path)
    image.load()
    require(image.format == 'PNG' and image.size == dimensions and image.mode == mode,
            path, f'expected {dimensions} {mode} PNG, got {image.size} {image.mode} {image.format}')
    require('srgb' in image.info, path, 'missing sRGB declaration')
    require('transparency' not in image.info, path, 'unexpected PNG transparency chunk')
    return image


def mask(image, path, color):
    alpha = image.getchannel('A')
    require(alpha.getextrema() == (0, 255), path, 'mask must have transparent and opaque pixels')
    require(all(pixel[:3] == (color, color, color) for pixel in image.getdata() if pixel[3]),
            path, 'mask uses more than one foreground color')


def safe_circle(alpha, radius_ratio, path):
    center = (alpha.width - 1) / 2
    limit = (alpha.width * radius_ratio) ** 2
    for y in range(alpha.height):
        for x in range(alpha.width):
            if alpha.getpixel((x, y)) >= 16:
                require((x - center) ** 2 + (y - center) ** 2 <= limit, path, 'mark exceeds icon safe area')


def png_ios():
    catalog = IOS / 'AppIcon.appiconset'
    store_icon = STORE / 'app-store-icon-1024.png'
    png(store_icon, (1024, 1024), 'RGB')
    entries = json.loads((ROOT / catalog / 'Contents.json').read_text())['images']
    for record in entries:
        size = int(float(record['size'].split('x')[0]) * int(record.get('scale', '1x')[0]))
        file = catalog / record['filename']
        png(file, (size, size), 'RGB')
        require((ROOT / file).read_bytes() == (ROOT / RELEASE / 'icons/ios' / file.name).read_bytes(),
                file, 'differs from Fastlane icon')
        if record['idiom'] == 'ios-marketing':
            require((ROOT / file).read_bytes() == (ROOT / store_icon).read_bytes(), file, 'differs from App Store icon')
    extension = APPEXT / 'AppIcon.appiconset/AppIcon.png'
    png(extension, (1024, 1024), 'RGB')
    require((ROOT / extension).read_bytes() == (ROOT / store_icon).read_bytes(), extension, 'differs from containing app')


def png_android():
    for density, scale in SIZES.items():
        mipmap = ANDROID / f'mipmap-{density}'
        png(mipmap / 'ic_launcher.png', (int(48 * scale),) * 2, 'RGBA')
        round_icon = mipmap / 'ic_launcher_round.png'
        png(round_icon, (int(48 * scale),) * 2, 'RGBA')
        layer = (int(108 * scale),) * 2
        png(mipmap / 'ic_launcher_background.png', layer, 'RGB')
        foreground = mipmap / 'ic_launcher_foreground.png'
        safe_circle(png(foreground, layer, 'RGBA').getchannel('A'), 33 / 108, foreground)
        monochrome = mipmap / 'ic_launcher_monochrome.png'
        mask(png(monochrome, layer, 'RGBA'), monochrome, 255)
        notification = mipmap / 'ic_notification.png'
        mask(png(notification, (int(24 * scale),) * 2, 'RGBA'), notification, 255)
        for file in (ROOT / mipmap).glob('ic_*.png'):
            peer = ROOT / RELEASE / 'icons/android' / mipmap.name / file.name
            require(file.read_bytes() == peer.read_bytes(), file, 'differs from Fastlane icon')
        for variant in ('', '-night'):
            splash = ANDROID / f'drawable{variant}-{density}/splash_system.png'
            safe_circle(png(splash, (int(288 * scale),) * 2, 'RGBA').getchannel('A'), 1 / 3, splash)
    play_icon = STORE / 'google-play-icon-512.png'
    png(play_icon, (512, 512), 'RGBA')
    require((ROOT / play_icon).stat().st_size <= 1024 * 1024, play_icon, 'exceeds Play Console limit')
    png(STORE / 'google-play-feature-1024x500.png', (1024, 500), 'RGB')


def desktop():
    for path in (ROOT / DESKTOP / 'osx/menuIcons').glob('*Template*.png'):
        size = int(re.search(r'\d+(?=Template)', path.stem)[0])
        size *= 2 if path.stem.endswith('@2x') else 1
        mask(png(path, (size, size), 'RGBA'), path, 0)
    for path, height in ((DESKTOP / 'windows/installer-banner.bmp', 58),
                          (DESKTOP / 'windows/installer-dialog.bmp', 312)):
        with Image.open(ROOT / path) as image:
            require(image.format == 'BMP' and image.size == (493, height) and image.mode == 'RGB',
                    path, 'expected 24-bit installer BMP')
    for path, sizes in ((DESKTOP / 'icon.ico', (16, 20, 24, 32, 40, 48, 64, 128, 256)),
                        (WEB / 'favicon/favicon.ico', (16, 24, 32, 48, 64))):
        with Image.open(ROOT / path) as image:
            require(image.ico.sizes() == {(size, size) for size in sizes}, path, 'incomplete ICO frames')
    path = DESKTOP / 'icon.icns'
    data = (ROOT / path).read_bytes()
    require(struct.unpack_from('>4sI', data) == (b'icns', len(data)), path, 'invalid ICNS header')
    offset = 8
    kinds = set()
    while offset < len(data):
        kind, length = struct.unpack_from('>4sI', data, offset)
        require(8 < length <= len(data) - offset, path, 'invalid ICNS chunk length')
        kinds.add(kind)
        offset += length
    require(kinds == {b'icp4', b'icp5', b'ic07', b'ic08', b'ic09', b'ic10', b'ic11', b'ic12', b'ic13', b'ic14'},
            path, 'incomplete ICNS frames')


def main():
    png_ios()
    png_android()
    desktop()
    maskable = WEB / 'favicon/android-chrome-maskable-512x512.png'
    png(maskable, (512, 512), 'RGB')
    safe_circle(render(svg(100, 100, centered(mark(), .8)), 512, 512, 'RGBA').getchannel('A'), .4, maskable)
    png(Path('branding/preview.png'), (1440, 980), 'RGB')
    print('Verified store images, Apple and Android asset catalogs, adaptive and tray masks, ICO and ICNS frames.')


if __name__ == '__main__':
    main()
