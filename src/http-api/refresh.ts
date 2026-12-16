/*
Copyright 2025 The Matrix.org Foundation C.I.C.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

import { type AccessTokens, type IHttpOpts } from "./interface.ts";

/**
 * This is an internal module. See {@link MatrixHttpApi} for the public class.
 */

export const enum TokenRefreshOutcome {
    Success = "success",
    Failure = "failure",
    Logout = "logout",
}

type Opts = Pick<IHttpOpts, "logger" | "refreshToken" | "accessToken">;

/**
 * This class is responsible for the access token of authenticated requests and for handling
 * Unknown Token errors (via {@link TokenManager.handleUnknownToken}).
 *
 * ixo fork: OAuth2 (MSC2965/MSC3861) token refresh and revocation were removed together with `src/oauth/`.
 * Without them the SDK can never refresh a token, so this keeps exactly the behaviour upstream had for a
 * session without an OAuth2 client config: an unknown token ends the session, unless the access token was
 * replaced (e.g. via `MatrixClient.setAccessToken`) while the failed request was in flight, in which case
 * the request is retried with the new token.
 */
export class TokenManager {
    /**
     * @param opts - the HTTP options; the current access token is read from them at the start of each request.
     */
    public constructor(private readonly opts: Opts) {}

    /**
     * This function is called before every request.
     * @returns a snapshot containing the access token and other properties which must be passed to the handleUnknownToken
     *     handler if an M_UNKNOWN_TOKEN error is encountered.
     */
    public async prepareForRequest(): Promise<AccessTokens> {
        return {
            accessToken: this.opts.accessToken!,
            refreshToken: this.opts.refreshToken,
            expiry: undefined,
        };
    }

    /**
     * This function is called when an M_UNKNOWN_TOKEN error is encountered.
     * @param snapshot - the snapshot returned by prepareForRequest
     * @param attempt - the number of attempts made for this request so far (unused since token refresh was removed)
     * @returns {@link TokenRefreshOutcome.Success} if the access token has changed since the request was made (so it
     *     should be retried), otherwise {@link TokenRefreshOutcome.Logout}.
     */
    public async handleUnknownToken(snapshot: AccessTokens, attempt: number): Promise<TokenRefreshOutcome> {
        if (snapshot.accessToken === this.opts.accessToken) {
            // Same message as upstream logs when it has no refresh token or no OAuth2 client config.
            this.opts.logger?.error("Unable to refresh token - no refresh token or OAuth2 client config");
            return TokenRefreshOutcome.Logout;
        }

        // The token was changed behind us while the request was in flight: retry with the new one
        return TokenRefreshOutcome.Success;
    }
}
