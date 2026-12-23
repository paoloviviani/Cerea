/** The web's routes answer a `ConnectorRefusal` with the status and words they always have. */
import { error } from "@sveltejs/kit";
import { ConnectorRefusal } from "./manage.ts";

export async function refusalAsError<T>(work: Promise<T> | (() => Promise<T>)): Promise<T> {
	try {
		return await (typeof work === "function" ? work() : work);
	} catch (err) {
		if (err instanceof ConnectorRefusal) error(err.status, err.message);
		throw err;
	}
}
