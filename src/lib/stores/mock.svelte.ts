/** Throwaway: which sidebar drawing is on ("", "a", "b"). */
export const mock = $state({ mode: "" });
export function readMock() {
	mock.mode = globalThis.localStorage?.getItem("mock") ?? "";
}
