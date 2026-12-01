/** Every container the manager creates carries these; everything else is refused. */
export const LABEL_MANAGED = "cerea.sandbox";
export const LABEL_INSTANCE = "cerea.sandbox.instance";
export const LABEL_LEASE = "cerea.sandbox.lease";
export const LABEL_OWNER = "cerea.sandbox.owner";
export const LABEL_KIND = "cerea.sandbox.kind";
export const NAME_PREFIX = "cerea-sbx-";

/** Whether a container's labels say it is this manager instance's. */
export function isManaged(labels: Record<string, string> | null | undefined, instance: string) {
	return labels?.[LABEL_MANAGED] === "1" && labels?.[LABEL_INSTANCE] === instance;
}

/** Class P: the named volume that holds an environment's home, and its names. */
export const VOLUME_PREFIX = "cerea-sbx-vol-";
export const LABEL_VOLUME = "cerea.sandbox.volume";
/** The home directory inside a hosted machine: the volume's one mount point. */
export const MACHINE_HOME = "/home/galopin";
/** The Docker kind label value of a hosted machine. */
export const KIND_MACHINE = "machine";
