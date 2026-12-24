import { useState } from 'react';

import generateUID from '@proton/utils/generateUID';

import LogoBase, { type LogoProps } from './LogoBase';

import './MailLogo.scss';

type Color = 'brand' | 'invert';

interface Props extends LogoProps {
    color?: Color;
}

// Origami lift: Proton branding replaced with the Origami bird +
// wordmark. The folded bird geometry comes from assets/origami-bird.svg
// in the Origami repo; with no background tile the bird (and wordmark)
// follow the theme's text colour, dark on light themes and light on dark
// themes, while background-coloured edge strokes keep the original
// separated-fold look smooth.
const BIRD_POLYGONS = [
    '58,67 233,116 194,262',
    '233,116 365,313 194,262',
    '194,262 112,456 229,390',
    '194,262 229,390 365,313',
    '306,215 367,161 418,162 365,313',
    '418,162 409,201 464,201',
];

const OrigamiBird = () => (
    <g
        fill="var(--text-norm, currentColor)"
        stroke="var(--origami-logo-bg, var(--sidebar-background-color, var(--background-norm)))"
        strokeWidth="8"
        strokeLinejoin="round"
        strokeLinecap="round"
    >
        {BIRD_POLYGONS.map((points) => (
            <polygon key={points} points={points} />
        ))}
    </g>
);

const Wordmark = ({ x = 44 }: { x?: number }) => (
    <text
        className="origami-logo-wordmark"
        x={x}
        y="26"
        fontSize="18"
        fontWeight="500"
        fill="currentColor"
        style={{ fill: 'var(--text-norm, currentColor)' }}
    >
        Origami
    </text>
);

const ProtonLogo = ({ variant = 'with-wordmark', color: _color, ...rest }: Props) => {
    const [uid] = useState(generateUID('logo'));

    if (variant === 'with-wordmark') {
        return (
            <LogoBase uid={uid} logoWidth={146} logoHeight={36} title="Origami" variant={variant} {...rest}>
                <svg x="0" y="0" width="36" height="36" viewBox="48 52 428 418" aria-hidden="true">
                    <OrigamiBird />
                </svg>
                <Wordmark />
            </LogoBase>
        );
    }

    if (variant === 'wordmark-only') {
        return (
            <LogoBase uid={uid} logoWidth={104} logoHeight={36} title="Origami" variant={variant} {...rest}>
                <Wordmark x={0} />
            </LogoBase>
        );
    }

    return (
        <LogoBase uid={uid} logoWidth={36} logoHeight={36} title="Origami" variant={variant} {...rest}>
            <svg x="0" y="0" width="36" height="36" viewBox="48 52 428 418" aria-hidden="true">
                <OrigamiBird />
            </svg>
        </LogoBase>
    );
};

export default ProtonLogo;
