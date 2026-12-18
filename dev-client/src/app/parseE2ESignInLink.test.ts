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

import {parseE2ESignInLink} from 'terraso-mobile-client/app/parseE2ESignInLink';

describe('parseE2ESignInLink', () => {
  test('returns the refresh token from a sign-in link', () => {
    expect(
      parseE2ESignInLink('org.terraso.landpks://e2e-login?rtoken=a.b-c_d'),
    ).toBe('a.b-c_d');
  });

  test.each([
    ['another path', 'org.terraso.landpks://oauth2redirect?rtoken=abc'],
    ['no token', 'org.terraso.landpks://e2e-login'],
    ['an empty token', 'org.terraso.landpks://e2e-login?rtoken='],
    [
      'the dev launcher link',
      'exp+landpks://expo-development-client/?url=http://localhost:8081',
    ],
  ])('ignores %s', (_, url) => {
    expect(parseE2ESignInLink(url)).toBeUndefined();
  });
});
