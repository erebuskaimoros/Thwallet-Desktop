import { useId } from 'react'

import clsx from 'clsx'

type Props = {
  className?: string
}

/**
 * Thwallet Desktop wordmark & emblem (keeps exported symbol name for minimal
 * diff against upstream ASGARDEX Desktop imports).
 */
export const AsgardexLogo = ({ className }: Props) => {
  const id = useId().replace(/:/g, '')
  const accentId = `thwallet-accent-${id}`

  return (
    <svg
      className={clsx(className)}
      width="196"
      height="55"
      viewBox="0 0 196 55"
      fill="none"
      role="img"
      aria-label="Thwallet">
      <defs>
        <linearGradient id={accentId} x1="8" y1="8" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#20f0a0" />
          <stop offset="1" stopColor="#14b8e8" />
        </linearGradient>
      </defs>
      {/* Shield/lightning mark */}
      <path
        d="M25 8L41 15.5V27.5C41 36.6 34.1 43.9 25 46.5C15.9 43.9 9 36.6 9 27.5V15.5L25 8Z"
        stroke={`url(#${accentId})`}
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <path d="M27.5 16L18.5 28H25L22.5 38.5L31.5 26.5H25L27.5 16Z" fill={`url(#${accentId})`} />
      {/* Wordmark */}
      <text
        x="52"
        y="34"
        className="fill-current"
        fontFamily="system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
        fontSize="24"
        fontWeight="700"
        letterSpacing="0.06em">
        THWALLET
      </text>
    </svg>
  )
}
