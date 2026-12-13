import React from 'react';

interface MicrosoftLogoProps {
  size?: number;
  className?: string;
}

/**
 * The Microsoft logo (four-square symbol), as Microsoft's identity-platform branding guidelines
 * specify for "Sign in with Microsoft": #F25022, #7FBA00, #00A4EF and #FFB900 squares on a 21×21
 * grid. Shown unaltered next to Microsoft sign-in actions and the signed-in account.
 */
export const MicrosoftLogo: React.FC<MicrosoftLogoProps> = ({ size = 15, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 21 21"
    aria-hidden="true"
    focusable="false"
    className={className ? `microsoft-logo ${className}` : 'microsoft-logo'}
  >
    <rect x="1" y="1" width="9" height="9" fill="#F25022" />
    <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
    <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
    <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
  </svg>
);
