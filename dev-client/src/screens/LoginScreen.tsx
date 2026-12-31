/*
 * Copyright © 2023 Technology Matters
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

import {useCallback, useEffect, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Platform, StyleSheet} from 'react-native';
import {ActivityIndicator} from 'react-native-paper';
import {SafeAreaView} from 'react-native-safe-area-context';

import {
  AppleAuthenticationButton,
  AppleAuthenticationButtonStyle,
  AppleAuthenticationButtonType,
} from 'expo-apple-authentication';

import {Button} from 'native-base';
import {usePostHog} from 'posthog-react-native';

import {
  clearAccountDeletedEmail,
  setHasToken,
} from 'terraso-client-shared/account/accountSlice';
import GoogleLogo from 'terraso-client-shared/assets/google.svg';
import MicrosoftLogo from 'terraso-client-shared/assets/microsoft.svg';

import LandPKSLogo from 'terraso-mobile-client/assets/landpks-logo.svg';
import TerrasoLogo from 'terraso-mobile-client/assets/terraso-logo.svg';
import {auth, AuthProvider} from 'terraso-mobile-client/auth';
import {AccountDeletedDialog} from 'terraso-mobile-client/components/dialogs/AccountDeletedDialog';
import {
  Box,
  Column,
  Heading,
  Row,
  Text,
} from 'terraso-mobile-client/components/NativeBaseAdapters';
import {useIsOffline} from 'terraso-mobile-client/hooks/connectivityHooks';
import {useNavigation} from 'terraso-mobile-client/navigation/hooks/useNavigation';
import {OfflineSignInBox} from 'terraso-mobile-client/screens/LocationScreens/components/soilId/alertBoxes/OfflineSignInBox';
import {VersionIndicator} from 'terraso-mobile-client/screens/UserSettingsScreen/components/VersionIndicatorComponent';
import {useDispatch, useSelector} from 'terraso-mobile-client/store';
import {theme} from 'terraso-mobile-client/theme';

const showAppleAuth = Platform.OS === 'ios';

type LoginButtonsProps = {
  onPress: (provider: AuthProvider) => void;
};

const LoginButtons = ({onPress}: LoginButtonsProps) => {
  const {t} = useTranslation();
  return (
    <Button.Group direction="column" space={5}>
      <Button
        testID="login-google-button"
        style={styles.loginButton}
        _text={styles.loginButtonText}
        size="lg"
        onPress={() => onPress('google')}
        startIcon={<GoogleLogo />}>
        {t('account.google_login')}
      </Button>
      <Button
        testID="login-microsoft-button"
        style={styles.loginButton}
        _text={styles.loginButtonText}
        size="lg"
        onPress={() => onPress('microsoft')}
        startIcon={<MicrosoftLogo />}>
        {t('account.microsoft_login')}
      </Button>
      {showAppleAuth ? (
        <AppleAuthenticationButton
          testID="login-apple-button"
          buttonType={AppleAuthenticationButtonType.SIGN_IN}
          buttonStyle={AppleAuthenticationButtonStyle.WHITE}
          style={styles.appleloginButton}
          onPress={() => onPress('apple')}
        />
      ) : (
        <></>
      )}
    </Button.Group>
  );
};

export const LoginScreen = () => {
  const {t} = useTranslation();
  const navigation = useNavigation();
  const posthog = usePostHog();
  const loggedIn = useSelector(
    state => state.account.currentUser.data !== null,
  );
  const accountDeletedEmail = useSelector(
    state => state.account.accountDeletedEmail,
  );
  const [isLoading, setIsLoading] = useState(false);

  // note: we intentionally run this on every render,
  // so we can't accidentally get stuck on this view because
  // it was navigated to while there is already user data

  const dispatch = useDispatch();
  const onPress = useCallback(
    async (providerName: AuthProvider) => {
      try {
        setIsLoading(true);
        const result = await auth(providerName);
        dispatch(setHasToken(true));

        // Track login event with new_account flag
        posthog?.capture('login', {
          login_provider: providerName,
          platform: Platform.OS,
          new_account: result?.is_new_account || false,
        });
      } catch (e) {
        console.error(e);
      } finally {
        setIsLoading(false);
      }
    },
    [dispatch, posthog],
  );

  const isOffline = useIsOffline();

  const dismissAccountDeleted = useCallback(
    () => dispatch(clearAccountDeletedEmail()),
    [dispatch],
  );

  useEffect(() => {
    if (loggedIn) {
      navigation.replace('BOTTOM_TABS');
    }
  }, [loggedIn, navigation]);

  return (
    <SafeAreaView
      edges={['top', 'left', 'right', 'bottom']}
      style={[
        styles.safeAreaContainer,
        {backgroundColor: theme.colors.primary.main},
      ]}>
      {accountDeletedEmail && (
        <AccountDeletedDialog
          email={accountDeletedEmail}
          onDismiss={dismissAccountDeleted}
        />
      )}
      <Column
        testID="login-screen"
        height="full"
        justifyContent="space-between"
        padding="md">
        <Column alignItems="center" flexGrow={1} justifyContent="center">
          <LandPKSLogo width="144px" height="144px" />
          <Heading
            variant="h3"
            fontWeight="bold"
            fontSize="30px"
            marginTop="34px"
            color="primary.contrast"
            textAlign="center">
            {t('login.title')}
          </Heading>
          <Heading
            variant="h5"
            color="primary.contrast"
            fontSize="22px"
            marginTop="14px"
            textAlign="center">
            {t('login.subtitle')}
          </Heading>
        </Column>
        <Column alignItems="center" flexGrow={1}>
          {isLoading ? (
            <ActivityIndicator
              size="large"
              color={theme.colors.primary.contrast}
            />
          ) : isOffline ? (
            <Row marginHorizontal="lg">
              <Box flex={1}>
                <OfflineSignInBox />
              </Box>
            </Row>
          ) : (
            <LoginButtons onPress={onPress} />
          )}
          <Text color="primary.contrast" mt="md">
            <VersionIndicator />
          </Text>
        </Column>
        <Column alignItems="center">
          <Row alignItems="flex-end">
            <Text variant="body1" color="primary.contrast" mr="5px" mb="6px">
              {t('login.from')}
            </Text>
            <TerrasoLogo width="122px" height="39px" />
          </Row>
        </Column>
      </Column>
    </SafeAreaView>
  );
};

// When the native Apple login button (whose appearance we cannot change)
// is shown, adjust the Microsoft and Google login buttons to match.
//
// Otherwise, show the all-caps green text on the buttons per the design.
const styles = StyleSheet.create({
  safeAreaContainer: {
    flex: 1,
  },
  loginButton: showAppleAuth
    ? {
        backgroundColor: theme.colors.background.default,
        borderRadius: 0,
      }
    : {
        backgroundColor: theme.colors.background.default,
        justifyContent: 'flex-start',
      },
  loginButtonText: showAppleAuth
    ? {
        color: '#000',
        fontSize: 16,
        fontWeight: 600,
        letterSpacing: -0.1,
      }
    : {
        color: 'primary.main',
        textTransform: 'uppercase',
      },
  appleloginButton: {
    width: 275,
    height: 44,
  },
});
