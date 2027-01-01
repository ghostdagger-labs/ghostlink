import { createApp } from 'vue'
import * as core from '@tauri-apps/api/core'
import { GhostlinkPlugin } from '@ghostdagger/ghostlink-vue'
import { createTauriClient } from '@ghostdagger/ghostlink-desktop/tauri'
import Pilot from './Pilot.vue'

// Alternate entry point only in the throwaway build. No wallet or media startup.
const client = createTauriClient({ plugin: true, core, restoreOnAttach: false })
createApp(Pilot).use(GhostlinkPlugin, client).mount('#app')
