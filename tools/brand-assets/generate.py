#!/usr/bin/env python3
"""Render Bettermost's checked-in production and store artwork from SVG."""

import argparse
import io
import json
import struct
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from xml.etree import ElementTree

import cairosvg
from PIL import Image, PngImagePlugin

ROOT = Path(__file__).resolve().parents[2]
SVG_DIR = Path(__file__).resolve().parent / 'svg'
WEB = Path('webapp/channels/src/images')
DESKTOP = Path('desktop/src/assets')
MOBILE = Path('mobile')
MOBILE_BASE = MOBILE / 'assets/base'
RELEASE = MOBILE_BASE / 'release'
ANDROID = MOBILE / 'android/app/src/main/res'
IOS = MOBILE / 'ios/Mattermost/Images.xcassets'
APPEXT = MOBILE / 'ios/NotificationService/Assets.xcassets'
CALLS_IOS = MOBILE / 'libraries/@mattermost/calls-native/ios/Resources'
STORE = Path('branding/store')

INK = '#1E1B4B'
MINT = '#2EF2C5'
IRIS = '#BAABFF'
TEAL = '#006658'
VIOLET = '#6347A5'
CLOUD = '#F8F6FC'
NIGHT = '#15112E'
MENTION = '#FFAA9B'

SIZES = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}


@lru_cache(maxsize=None)
def source(name):
    return (SVG_DIR / f'{name}.svg').read_text(encoding='utf-8')


def svg(width, height, body):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
            f'viewBox="0 0 {width} {height}">\n{body}\n</svg>\n')


def inner(document):
    return document.split('>', 1)[1].rsplit('</svg>', 1)[0].strip()


def place(body, x, y, scale):
    return f'<g transform="translate({x:g} {y:g}) scale({scale:g})">{body}</g>'


def centered(body, scale):
    offset = 50 * (1 - scale)
    return place(body, offset, offset, scale)


def mark(upper=MINT, lower=IRIS):
    return inner(source('mark')).replace(MINT, upper).replace(IRIS, lower)


def wordmark(color):
    return inner(source('wordmark')).replace('currentColor', color)


def logo(light=False):
    colors = (MINT, IRIS, CLOUD) if light else (TEAL, VIOLET, INK)
    return place(mark(*colors[:2]), 0, 0, .48) + place(wordmark(colors[2]), 51, 4, 1)


def plate(radius=0, inset=0):
    shape = inner(source('tile'))
    if radius:
        shape = shape.replace('id="plate"', f'id="plate" rx="{radius}"')
    return centered(shape, (100 - 2 * inset) / 100) if inset else shape


def tile(radius=0, inset=0, scale=.86, state='normal'):
    if radius == 50:
        background = inner(source('tile')).split('<rect ', 1)[0]
        background += '<circle cx="50" cy="50" r="49" fill="url(#tile-ink)"/>'
    else:
        background = plate(radius, inset)
    if state == 'normal':
        return background + centered(mark(), scale)
    indicator = MINT if state == 'unread' else MENTION
    return (background + place(mark(), 7, 8, .74) +
            f'<circle cx="79" cy="76" r="13" fill="{indicator}" stroke="{INK}" stroke-width="4"/>')


def tray(color, state, template=False):
    if state == 'normal':
        return centered(mark(color, color), 1)
    body = place(mark(color, color), 0, 4, .8)
    highlights = (MINT, MENTION) if color == CLOUD else (TEAL, '#B53550')
    dot = color if template else highlights[state == 'mention']
    if state == 'unread':
        return body + f'<circle cx="80" cy="76" r="10" fill="{dot}"/>'
    return body + (f'<path d="M79 61H83L93 71V80L83 90H77L67 80V71L77 61Z" fill="{dot}" '
                   'fill-rule="evenodd"/>')


def filled(width, height, color):
    return svg(width, height, f'<rect width="100%" height="100%" fill="{color}"/>')


def substitute(document, **values):
    for key, value in values.items():
        document = document.replace('{{' + key + '}}', value)
    return document


def export_document(name):
    return substitute(source(name), **{
        'mark': mark(), 'mark-dark': mark(TEAL, VIOLET),
        'logo-light': logo(True), 'logo-dark': logo(), 'wordmark-light': wordmark(CLOUD),
        'app-tile': tile(radius=22, inset=2),
        **{f'tray-{state}': tray(INK, state, True) for state in ('normal', 'unread', 'mention')},
    })


@lru_cache(maxsize=64)
def render(document, width, height, mode):
    with Image.open(io.BytesIO(cairosvg.svg2png(bytestring=document.encode(),
                                              output_width=width, output_height=height))) as image:
        return image.convert(mode)


@dataclass
class Outputs:
    check: bool
    count: int = 0
    differences: list = field(default_factory=list)

    def write(self, path, payload):
        destination = ROOT / path
        self.count += 1
        if destination.is_file() and destination.read_bytes() == payload:
            return
        if self.check:
            self.differences.append(path)
            return
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(payload)

    def text(self, path, output):
        self.write(path, output.encode())

    def png(self, path, document, width, height=None, mode='RGBA'):
        output = io.BytesIO()
        srgb = PngImagePlugin.PngInfo()
        srgb.add(b'sRGB', b'\0')
        render(document, width, width if height is None else height, mode).save(
            output, format='PNG', pnginfo=srgb, optimize=True,
        )
        self.write(path, output.getvalue())

    def ico(self, path, document, sizes):
        frames = [render(document, size, size, 'RGBA') for size in sorted(sizes, reverse=True)]
        data = io.BytesIO()
        frames[0].save(data, format='ICO', sizes=[(s, s) for s in sizes], append_images=frames[1:])
        self.write(path, data.getvalue())


def icns(document):
    # ICNS encodes the nominal size and scale in its four-byte chunk IDs.
    sizes = {b'icp4': 16, b'icp5': 32, b'ic07': 128, b'ic08': 256, b'ic09': 512,
             b'ic11': 32, b'ic12': 64, b'ic13': 256, b'ic14': 512, b'ic10': 1024}
    chunks = []
    for kind, size in sizes.items():
        frame = io.BytesIO()
        render(document, size, size, 'RGBA').save(frame, format='PNG', optimize=True)
        payload = frame.getvalue()
        chunks.append(struct.pack('>4sI', kind, len(payload) + 8) + payload)
    body = b''.join(chunks)
    return struct.pack('>4sI', b'icns', len(body) + 8) + body


def bindings(out):
    channels = WEB.parent / 'components'
    mark_paths = [path.attrib['d'] for path in ElementTree.fromstring(source('mark'))]
    wordmark_path = ElementTree.fromstring(source('wordmark'))[0].attrib['d']
    for folder, include_wordmark in (
            (channels / 'widgets/icons', True),
            (Path('desktop/src/renderer/components/Images'), True),
            (MOBILE / 'app/components/brand_mark', False)):
        paths = f"export const upperPath = '{mark_paths[0]}';\nexport const lowerPath = '{mark_paths[1]}';\n"
        if include_wordmark:
            paths += f"export const wordmarkPath = '{wordmark_path}';\n"
        year = 2016 if folder.parts[0] == 'desktop' else 2015
        out.text(folder / 'brand_paths.ts', f'// Copyright (c) {year}-present Mattermost, Inc. All Rights Reserved.\n'
                 '// See LICENSE.txt for license information.\n\n'
                 '// Generated by tools/brand-assets/generate.py.\n' + paths)
    out.text(channels / 'initial_loading_screen/initial_loading_screen_template.html', f'''<div id="initialPageLoadingScreen" class="LoadingScreen">
    <div id="initialPageLoadingAnimation" class="LoadingAnimation" aria-hidden="true">
        <svg width="104" height="104" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
            <path class="LoadingAnimation__upper" d="{mark_paths[0]}"/>
            <path class="LoadingAnimation__lower" d="{mark_paths[1]}"/>
        </svg>
    </div>
</div>
''')


def web(out):
    favicon = WEB / 'favicon'
    default = svg(100, 100, tile(radius=22, inset=2, scale=.98))
    out.text(favicon / 'favicon.svg', default)
    out.ico(favicon / 'favicon.ico', default, (16, 24, 32, 48, 64))
    for size in (16, 24, 32, 64, 96):
        for name, state in (('default', 'normal'), ('unread', 'unread'), ('mentions', 'mention')):
            document = default if state == 'normal' else svg(100, 100, tile(radius=22, inset=2, state=state))
            out.png(favicon / f'favicon-{name}-{size}x{size}.png', document, size)
        if size in (16, 32, 96):
            out.png(favicon / f'favicon-{size}x{size}.png', default, size)
    square = svg(100, 100, tile())
    for size in (57, 60, 72, 76, 120, 144, 152, 180):
        out.png(favicon / f'apple-touch-icon-{size}x{size}.png', square, size, mode='RGB')
    for size in (192, 512):
        out.png(favicon / f'android-chrome-{size}x{size}.png', default, size)
    out.png(favicon / 'android-chrome-maskable-512x512.png', svg(100, 100, tile(scale=.8)), 512, mode='RGB')
    out.text(WEB / 'logo.svg', svg(322, 48, logo()))
    for name, width, height, light in (
            ('logo.png', 465, 91, False), ('logoWhite.png', 219, 36, True),
            ('logo-email.png', 288, 48, False), ('logo_email_blue.png', 264, 44, False),
            ('logo_email_dark.png', 264, 44, False), ('logo_email_gray.png', 132, 22, False)):
        out.png(WEB / name, svg(322, 48, logo(light)), width, height)
    for size in (50, 64):
        out.png(WEB / f'icon{size}x{size}.png', default, size)
    for name, color in (('green', '#087C62'), ('yellow', '#916100'), ('red', '#B53550')):
        out.png(WEB / f'status_{name}.png', svg(100, 100, mark(color, color)), 50)
    out.png(WEB / 'emoji/mattermost.png', svg(100, 100, mark(TEAL, VIOLET)), 64)
    for name, width, height in (('desktop', 1800, 1500), ('mobile', 1920, 2220)):
        out.png(WEB / f'deep-linking/deeplinking-{name}-img.png', export_document(f'device-{name}'), width, height)
    tour = source('theme-tour')
    themes = [(CLOUD, INK, TEAL, '220'), ('#242039', CLOUD, MINT, '380')]
    frames = [render(substitute(tour, **{'logo-light': logo(True)}, surface=surface,
                                foreground=foreground, accent=accent, selection=selection),
                     608, 277, 'RGB') for surface, foreground, accent, selection in themes]
    animation = io.BytesIO()
    frames[0].save(animation, format='GIF', save_all=True, append_images=frames[1:], duration=1850, loop=0)
    out.write(WEB / 'Customize-Your-Experience.gif', animation.getvalue())


def desktop(out):
    icon = svg(100, 100, tile(radius=22, inset=7))
    out.write(DESKTOP / 'icon.icns', icns(icon))
    out.ico(DESKTOP / 'icon.ico', icon, (16, 20, 24, 32, 40, 48, 64, 128, 256))
    out.png(DESKTOP / 'appicon_48.png', icon, 48)
    out.png(DESKTOP / 'appicon_with_spacing_32.png', svg(100, 100, tile(radius=22, inset=15, scale=.68)), 32)
    out.png(DESKTOP / 'linux/app_icon.png', icon, 512)
    for size in (16, 24, 32, 48, 64, 128, 256, 512):
        out.png(DESKTOP / f'icons/{size}x{size}.png', icon, size)
    out.text(DESKTOP / 'thumbnails/mattermost.svg', icon)
    for state, mac in (('normal', ''), ('unread', 'Unread'), ('mention', 'Mention')):
        for size in (16, 20, 24, 32):
            for scale, suffix in ((1, ''), (2, '@2x')):
                out.png(DESKTOP / f'osx/menuIcons/MenuIcon{mac}{size}Template{suffix}.png',
                        svg(100, 100, tray('#000000', state, True)), size * scale)
        modifier = '' if state == 'normal' else f'_{state}'
        for theme, color in (('dark', INK), ('light', CLOUD)):
            document = svg(100, 100, tray(color, state))
            for scale, suffix in ((1, ''), (2, '@2x')):
                out.png(DESKTOP / f'linux/top_bar_{theme}{modifier}_16{suffix}.png', document, 16 * scale)
            out.ico(DESKTOP / f'windows/tray_{theme}{modifier}.ico', document, (16, 20, 24, 32, 48, 64))
        out.text(Path(f'desktop/resources/windows/tray{modifier}.svg'), svg(100, 100, tray(INK, state)))
    out.png(DESKTOP / 'osx/DMG_BG.png', export_document('installer-dmg'), 542, 353, mode='RGB')
    for name, height in (('banner', 58), ('dialog', 312)):
        output = io.BytesIO()
        render(export_document(f'installer-{name}'), 493, height, 'RGB').save(output, format='BMP')
        out.write(DESKTOP / f'windows/installer-{name}.bmp', output.getvalue())


def adaptive_xml():
    return '''<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@mipmap/ic_launcher_background"/>
    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
    <monochrome android:drawable="@mipmap/ic_launcher_monochrome"/>
</adaptive-icon>
'''


def android(out):
    for root in (ANDROID, RELEASE / 'icons/android'):
        for name in ('ic_launcher', 'ic_launcher_round'):
            out.text(root / f'mipmap-anydpi-v26/{name}.xml', adaptive_xml())
        for density, factor in SIZES.items():
            mipmap = root / f'mipmap-{density}'
            out.png(mipmap / 'ic_launcher.png', svg(100, 100, tile(radius=21, inset=3)), int(48 * factor))
            out.png(mipmap / 'ic_launcher_round.png', svg(100, 100, tile(radius=50, scale=.8)), int(48 * factor))
            out.png(mipmap / 'ic_launcher_background.png', svg(100, 100, plate()), int(108 * factor), mode='RGB')
            out.png(mipmap / 'ic_launcher_foreground.png', svg(100, 100, centered(mark(), .61)), int(108 * factor))
            out.png(mipmap / 'ic_launcher_monochrome.png', svg(100, 100, centered(mark('#FFFFFF', '#FFFFFF'), .61)), int(108 * factor))
            out.png(mipmap / 'ic_notification.png', svg(100, 100, mark('#FFFFFF', '#FFFFFF')), int(24 * factor))
    for root in (ANDROID, RELEASE / 'splash_screen/android'):
        for density, factor in SIZES.items():
            for suffix, colors, bg in (('', (TEAL, VIOLET), CLOUD), ('-night', (MINT, IRIS), NIGHT)):
                drawable = root / f'drawable{suffix}-{density}'
                out.png(drawable / 'splash.png', svg(100, 100, centered(mark(*colors), .91)), int(96 * factor))
                out.png(drawable / 'splash_background.png', filled(1, 1, bg), 1, mode='RGB')
                out.png(drawable / 'splash_system.png', svg(100, 100, centered(mark(*colors), .46)), int(288 * factor))


def ios(out):
    catalog = IOS / 'AppIcon.appiconset'
    entries = json.loads((ROOT / catalog / 'Contents.json').read_text())['images']
    square = svg(100, 100, tile())
    sizes = {entry['filename']: int(float(entry['size'].split('x')[0]) * int(entry.get('scale', '1x')[0]))
             for entry in entries}
    for filename, size in sizes.items():
        for folder in (catalog, RELEASE / 'icons/ios'):
            out.png(folder / filename, square, size, mode='RGB')
    extension = APPEXT / 'AppIcon.appiconset'
    out.png(extension / 'AppIcon.png', square, 1024, mode='RGB')
    for folder, metadata in ((APPEXT, {}), (extension, {'images': [
            {'filename': 'AppIcon.png', 'idiom': 'universal', 'platform': 'ios', 'size': '1024x1024'}]})):
        out.text(folder / 'Contents.json', json.dumps({**metadata, 'info': {'author': 'xcode', 'version': 1}}, indent=2) + '\n')
    for folder in (IOS, RELEASE / 'splash_screen/ios'):
        for scale, suffix in ((1, ''), (2, '@2x'), (3, '@3x')):
            for dark, colors, bg in (('', (TEAL, VIOLET), CLOUD), ('Dark', (MINT, IRIS), NIGHT)):
                out.png(folder / f'SplashBackground.imageset/SplashBackground{dark}{suffix}.png',
                        filled(1, 1, bg), scale, mode='RGB')
                icon = f'SplashIcon{"_" + dark if dark else ""}{suffix}.png'
                out.png(folder / 'SplashIcon.imageset' / icon, svg(100, 100, centered(mark(*colors), .91)), 300 * scale)
    for scale, suffix in ((1, ''), (2, '@2x'), (3, '@3x')):
        out.png(CALLS_IOS / f'MMCallKitIcon{suffix}.png', svg(100, 100, mark('#FFFFFF', '#FFFFFF')), 40 * scale)
    out.png(RELEASE / 'splash_screen/ios/splash.png', svg(100, 100, mark(TEAL, VIOLET)), 667)


def remaining(out):
    square = svg(100, 100, tile())
    out.png(STORE / 'app-store-icon-1024.png', square, 1024, mode='RGB')
    fastlane = MOBILE / 'fastlane/metadata/android/en-US/images'
    for destination in (STORE / 'google-play-icon-512.png', fastlane / 'icon.png'):
        out.png(destination, square, 512)
    feature = source('feature')
    for destination in (STORE / 'google-play-feature-1024x500.png', fastlane / 'featureGraphic.png'):
        out.png(destination, feature, 1024, 500, mode='RGB')
    tv_plate = plate().replace('width="100" height="100"', 'width="1280" height="720"')
    tv = svg(1280, 720, tv_plate + place(logo(True), 157, 283, 3))
    out.png(fastlane / 'tvBanner.png', tv, 1280, 720, mode='RGB')
    out.png(Path('branding/preview.png'), export_document('preview'), 1440, 980, mode='RGB')
    out.png(MOBILE_BASE / 'images/icon.png', square, 152, mode='RGB')
    out.png(MOBILE_BASE / 'images/logo.png', svg(100, 100, mark(TEAL, VIOLET)), 667)
    out.png(MOBILE_BASE / 'images/emojis/mattermost.png', svg(100, 100, mark(TEAL, VIOLET)), 64)
    out.png(WEB / 'bot_default_icon.png', source('agent'), 256)
    out.png(Path('server/channels/app/users/bot_default_icon.png'), source('agent'), 256)
    calls = Path('plugins/calls/server/assets')
    out.text(calls / 'plugin_icon.svg', svg(40, 40, place(inner(source('calls')), 0, 0, .4)))
    out.png(calls / 'plugin_icon.png', source('calls'), 40)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='report missing or stale outputs without writing')
    args = parser.parse_args()
    out = Outputs(args.check)
    for generate in (bindings, web, desktop, android, ios, remaining):
        generate(out)
    if out.differences:
        parser.exit(1, 'Missing or stale brand assets:\n' + '\n'.join(map(str, sorted(out.differences))) + '\n')
    print(f'{"Verified" if out.check else "Generated"} {out.count} Bettermost assets.')


if __name__ == '__main__':
    main()
