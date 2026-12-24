import { useState } from 'react';

import generateUID from '@proton/utils/generateUID';

import LogoBase, { type LogoProps } from './LogoBase';

import './MailLogo.scss';

// Origami lift: Proton Mail branding replaced with the Origami bird +
// wordmark (geometry from assets/origami-bird.svg in the Origami repo).
// No background tile: the folded bird follows the theme's text colour
// (dark on light themes, light on dark themes). The original fold
// separations are kept by stroking the shared edges in the surrounding
// background colour — smooth vector edges, no grey shading and no mask.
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

const MailLogo = ({ variant = 'with-wordmark', hasTitle = true, ...rest }: LogoProps) => {
    const [uid] = useState(generateUID('logo'));

    let logoWidth: number;
    const logoHeight = 36;

    switch (variant) {
        case 'glyph-only':
            logoWidth = 36;
            break;
        case 'wordmark-only':
            logoWidth = 104;
            break;
        default:
            logoWidth = 146;
            break;
    }

    return (
        <LogoBase
            uid={uid}
            logoWidth={logoWidth}
            logoHeight={logoHeight}
            title={hasTitle ? 'Origami' : undefined}
            variant={variant}
            {...rest}
        >
            {variant === 'wordmark-only' ? (
                <text
                    className="origami-logo-wordmark"
                    x="0"
                    y="26"
                    fontSize="18"
                    fontWeight="500"
                    fill="currentColor"
                    style={{ fill: 'var(--text-norm, currentColor)' }}
                >
                    Origami
                </text>
            ) : (
                <>
                    <svg x="0" y="0" width="36" height="36" viewBox="48 52 428 418" aria-hidden="true">
                        <OrigamiBird />
                    </svg>
                    {variant === 'with-wordmark' && (
                        <text
                            className="origami-logo-wordmark"
                            x="44"
                            y="26"
                            fontSize="18"
                            fontWeight="500"
                            fill="currentColor"
                            style={{ fill: 'var(--text-norm, currentColor)' }}
                        >
                            Origami
                        </text>
                    )}
                </>
            )}
        </LogoBase>
    );
};

export default MailLogo;
