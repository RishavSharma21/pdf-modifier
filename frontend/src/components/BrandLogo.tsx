import React, { useId } from 'react';

interface BrandLogoProps {
  size?: number;
  className?: string;
}

/** Signature PDF Modifier mark: precision folded sheet, vector stylus nib, and AI sparkle. */
export const BrandLogo: React.FC<BrandLogoProps> = ({ size = 26, className = '' }) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const bgId = `blBg-${uid}`;
  const docId = `blDoc-${uid}`;
  const foldId = `blFold-${uid}`;
  const penId = `blPen-${uid}`;
  const sparkId = `blSpark-${uid}`;
  const shadowId = `blShadow-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="PDF Modifier Logo"
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0f172a" />
          <stop offset="52%" stopColor="#1d4ed8" />
          <stop offset="100%" stopColor="#0ea5e9" />
        </linearGradient>

        <linearGradient id={docId} x1="6.5" y1="5.5" x2="20" y2="26.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#f1f5f9" />
        </linearGradient>

        <linearGradient id={foldId} x1="15.2" y1="5.5" x2="20" y2="10.3" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#bae6fd" />
          <stop offset="100%" stopColor="#60a5fa" />
        </linearGradient>

        <linearGradient id={penId} x1="15" y1="16" x2="26" y2="27" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="55%" stopColor="#2563eb" />
          <stop offset="100%" stopColor="#1e40af" />
        </linearGradient>

        <linearGradient id={sparkId} x1="21.5" y1="3.8" x2="28.5" y2="10.8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#bae6fd" />
        </linearGradient>

        <filter id={shadowId} x="-18%" y="-18%" width="136%" height="136%">
          <feDropShadow dx="0" dy="1.4" stdDeviation="1.3" floodColor="#020617" floodOpacity="0.35" />
        </filter>
      </defs>

      {/* Deep obsidian-to-electric-cobalt squircle badge */}
      <rect width="32" height="32" rx="8" fill={`url(#${bgId})`} />
      <rect
        x="0.5"
        y="0.5"
        width="31"
        height="31"
        rx="7.5"
        stroke="rgba(255, 255, 255, 0.24)"
        strokeWidth="1"
      />

      {/* Folded PDF Sheet */}
      <g filter={`url(#${shadowId})`}>
        <path
          d="M6.5 7.5C6.5 6.39543 7.39543 5.5 8.5 5.5H15.2L20 10.3V24.5C20 25.6046 19.1046 26.5 18 26.5H8.5C7.39543 26.5 6.5 25.6046 6.5 24.5V7.5Z"
          fill={`url(#${docId})`}
        />
        <path
          d="M15.2 5.5V9.6C15.2 9.9866 15.5134 10.3 15.9 10.3H20L15.2 5.5Z"
          fill={`url(#${foldId})`}
        />
      </g>

      {/* Editable Vector Text Hairlines */}
      <rect x="9.1" y="10.2" width="4.8" height="1.9" rx="0.95" fill="#1e3a8a" />
      <rect x="9.1" y="13.8" width="7.8" height="1.9" rx="0.95" fill="#2563eb" />
      <rect x="9.1" y="17.4" width="4.6" height="1.9" rx="0.95" fill="#93c5fd" />

      {/* Precision Edit Stylus with Clean Indigo Framing */}
      <path
        d="M14.7 16.5L18.9 17.9L25.6 24.6C26.25 25.25 26.25 26.3 25.6 26.95C24.95 27.6 23.9 27.6 23.25 26.95L16.55 20.25L14.7 16.5Z"
        fill={`url(#${penId})`}
        stroke="#ffffff"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <path d="M17.8 19.8L19.6 18" stroke="#e0f2fe" strokeWidth="1.2" strokeLinecap="round" />

      {/* 4-Point AI Sparkle Star */}
      <path
        d="M25.2 3.8C25.4 6 26.2 6.8 28.4 7C26.2 7.2 25.4 8 25.2 10.2C25 8 24.2 7.2 22 7C24.2 6.8 25 6 25.2 3.8Z"
        fill={`url(#${sparkId})`}
      />
      <circle cx="22.1" cy="4.3" r="0.85" fill="#bae6fd" />
    </svg>
  );
};

interface AiAssistantMarkProps {
  size?: number;
  className?: string;
}

/** ChatGPT-inspired 6-fold interlocking aperture knot emblem for the AI assistant. */
export const AiAssistantMark: React.FC<AiAssistantMarkProps> = ({ size = 18, className = '' }) => {
  const petalPath = 'M10.7 9.75 L13.4 5.07 A3.12 3.12 0 1 1 16.1 9.75 L10.7 9.75';
  const angles = [0, 60, 120, 180, 240, 300];

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      {angles.map((angle) => (
        <path
          key={angle}
          d={petalPath}
          transform={`rotate(${angle} 12 12)`}
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
};
