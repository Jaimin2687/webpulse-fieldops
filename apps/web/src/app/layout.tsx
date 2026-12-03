import type {Metadata} from 'next'
import type {ReactNode} from 'react'
import './globals.css'

export const metadata: Metadata = {
  title: 'WebPulse FieldOps',
  description: 'Grid inspection workspace with predictive network adaptation.',
  other: {'page-type': 'software', 'site-kind': 'software'},
}

export default function RootLayout({children}: Readonly<{children: ReactNode}>) {
  return <html lang="en" data-type="software"><body><a className="skip" href="#workspace">Skip to workspace</a>{children}</body></html>
}
