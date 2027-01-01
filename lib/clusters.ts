import { parseClustersFromSettings, readSettingsFile, type ClusterSettings } from '@/lib/settings'

/** Includes resolved credentials. Use toPublicCluster before returning it to a client. */
export type Cluster = ClusterSettings

export async function getClusters(): Promise<Cluster[]> {
  const content = await readSettingsFile()
  return parseClustersFromSettings(content)
}
