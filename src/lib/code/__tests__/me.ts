/** `GET /api/v3/me` as far as the panel's sign-in check reads it. */
interface SignIn {
	signedIn?: boolean;
	fresh?: boolean;
	freshUntil?: string;
}

export const meAnswer = ({ signedIn = true, fresh = true, freshUntil }: SignIn = {}) => ({
	user: signedIn ? { id: "u1" } : null,
	recentSignInUntil:
		signedIn && fresh ? (freshUntil ?? new Date(Date.now() + 3_600_000).toISOString()) : null,
	features: { agents: true },
});

export const meResponse = (state?: SignIn) =>
	new Response(JSON.stringify(meAnswer(state)), { status: 200 });

/** A signed-out web session: `/me` is refused. */
export const signedOutResponse = () =>
	new Response(JSON.stringify({ status: 401, code: "unauthenticated", detail: "Sign in." }), {
		status: 401,
	});
