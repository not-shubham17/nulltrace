import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.nulltrace.scrubber',
  appName: 'NULLTRACE',
  webDir: 'dist',
  backgroundColor: '#000000',
  ios: {
    contentInset: 'automatic',
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;
