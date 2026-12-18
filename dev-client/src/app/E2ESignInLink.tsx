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

import {useEffect, useState} from 'react';
import {Linking} from 'react-native';

import {setHasToken} from 'terraso-client-shared/account/accountSlice';
import {refreshToken, removeToken} from 'terraso-client-shared/account/auth';
import {getAPIConfig} from 'terraso-client-shared/config';

import {parseE2ESignInLink} from 'terraso-mobile-client/app/parseE2ESignInLink';
import {APP_CONFIG} from 'terraso-mobile-client/config';
import {useNavigation} from 'terraso-mobile-client/navigation/hooks/useNavigation';
import {kvStorage} from 'terraso-mobile-client/persistence/kvStorage';
import {useDispatch, useSelector} from 'terraso-mobile-client/store';

/**
 * Test-only sign-in for the Maestro E2E flows (dev-client/e2e), which can't get through Google, Microsoft or Apple sign-in. The link carries a refresh token for a test user; the app trades it for fresh tokens the same way it does when a real user's access token expires. Opened on the welcome screen, it also skips ahead to the Sites screen. Only listens in dev builds run with E2E_ENABLED=true, so store builds can never act on the link. See e2e/README.md.
 */
export const E2ESignInLink = () => {
  if (!__DEV__ || !APP_CONFIG.e2eEnabled) {
    return null;
  }
  return <E2ESignInLinkListener />;
};

const E2ESignInLinkListener = () => {
  const dispatch = useDispatch();
  const navigation = useNavigation();
  const isLoggedIn = useSelector(
    state => state.account.currentUser.data !== null,
  );
  const [goToSitesOnceLoggedIn, setGoToSitesOnceLoggedIn] = useState(false);

  useEffect(() => {
    const subscription = Linking.addEventListener('url', ({url}) => {
      const rtoken = parseE2ESignInLink(url);
      if (!rtoken) {
        return;
      }
      // Read before signing in, while the screen is still the one the link arrived on.
      const onWelcomeScreen = isOnWelcomeScreen(navigation.getState());
      signIn(rtoken).then(signedIn => {
        if (signedIn) {
          // As for a returning user, so the welcome screen doesn't show on the next launch.
          kvStorage.setString(
            'welcomeScreenSeenForHash',
            APP_CONFIG.welcomeContentHash,
          );
          // Flows that only need a signed-in user open the link on the welcome screen to save time. Nothing there reacts to signing in, unlike the login screen, so go to the Sites screen once the account has loaded.
          setGoToSitesOnceLoggedIn(onWelcomeScreen);
        }
        dispatch(setHasToken(signedIn));
      });
    });
    return () => subscription.remove();
  }, [dispatch, navigation]);

  useEffect(() => {
    if (goToSitesOnceLoggedIn && isLoggedIn) {
      setGoToSitesOnceLoggedIn(false);
      navigation.reset({index: 0, routes: [{name: 'BOTTOM_TABS'}]});
    }
  }, [goToSitesOnceLoggedIn, isLoggedIn, navigation]);

  return null;
};

const isOnWelcomeScreen = (
  state: ReturnType<ReturnType<typeof useNavigation>['getState']> | undefined,
) => state?.routes[state.index]?.name === 'WELCOME';

const signIn = async (rtoken: string): Promise<boolean> => {
  try {
    await getAPIConfig().tokenStorage.setToken('rtoken', rtoken);
    await refreshToken();
    return true;
  } catch {
    // Never log the token or the link. The usual cause is a token minted on a different backend than TERRASO_BACKEND, expired, or for a user who's no longer active.
    console.error('E2E sign-in link: the backend rejected the refresh token');
    removeToken();
    return false;
  }
};
