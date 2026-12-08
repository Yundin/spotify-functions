import { Logger } from 'tslog'

export const logger = new Logger({
  name: 'spotify-functions',
  prettyLogTemplate: '{{yyyy}}-{{mm}}-{{dd}} {{hh}}:{{MM}}:{{ss}}\t{{logLevelName}}\t'
})
