// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {golosFonts, golosMarkdownStyles, golosTypography} from './golos_typography';
import {typography} from './typography';

describe('Golos Text on the sign-in and agent screens', () => {
    it('preserves the existing typography metrics and uses the correct default weights', () => {
        expect(golosTypography('Body', 200)).toEqual({...typography('Body', 200), ...golosFonts.regular});
        expect(golosTypography('Heading', 700)).toEqual({...typography('Heading', 700), ...golosFonts.semiBold});
        expect(golosTypography('Body', 100, 'SemiBold')).toEqual({...typography('Body', 100), ...golosFonts.semiBold});
        expect(golosTypography('Heading', 300, 'Regular')).toEqual({...typography('Heading', 300), ...golosFonts.regular});
    });

    it.each([
        ['ios', 'Golos Text', 'Golos Text'],
        ['android', 'GolosText-Regular', 'GolosText-SemiBold'],
    ] as const)('selects locally bundled Regular and SemiBold on %s', (os, regular, semiBold) => {
        jest.isolateModules(() => {
            const {Platform} = require('react-native') as typeof import('react-native');
            const original = Platform.OS;
            try {
                Platform.OS = os;
                const {golosFonts: faces} = require('./golos_typography') as typeof import('./golos_typography');
                expect(faces.regular).toEqual({fontFamily: regular, fontWeight: '400'});
                expect(faces.semiBold).toEqual({fontFamily: semiBold, fontWeight: '600'});
            } finally {
                Platform.OS = original;
            }
        });
    });

    it('does not modify cached channel styles, code, links or italic formatting', () => {
        const styles = Object.freeze({
            strong: Object.freeze({fontFamily: 'OpenSans-SemiBold'}),
            link: {fontFamily: 'OpenSans', color: '#0057B8'},
            code: {fontFamily: 'monospace'},
            emph: {fontFamily: 'OpenSans-Italic'},
        });
        const agent = golosMarkdownStyles(styles);
        expect(agent.strong).toEqual(golosFonts.semiBold);
        expect(agent.link).toEqual({...golosFonts.regular, color: '#0057B8'});
        expect(agent.code).toBe(styles.code);
        expect(agent.emph).toBe(styles.emph);
        expect(styles.strong.fontFamily).toBe('OpenSans-SemiBold');
        expect(styles.link.fontFamily).toBe('OpenSans');
    });
});
