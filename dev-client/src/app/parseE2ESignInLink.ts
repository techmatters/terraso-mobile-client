/*
 * Copyright © 2026 Technology Matters
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see https://www.gnu.org/licenses/.
 */

// Matched exactly, rather than with a URL parser, because we define the format: Maestro's sign-in flow (e2e/subflows/sign-in-as-test-user.yaml) is the only sender.
const E2E_SIGN_IN_LINK =
  /^org\.terraso\.landpks:\/\/e2e-login\?rtoken=([^&#]+)$/;

/** Returns the refresh token from an `org.terraso.landpks://e2e-login?rtoken=...` link, or undefined for any other link. */
export const parseE2ESignInLink = (url: string): string | undefined =>
  E2E_SIGN_IN_LINK.exec(url)?.[1];
