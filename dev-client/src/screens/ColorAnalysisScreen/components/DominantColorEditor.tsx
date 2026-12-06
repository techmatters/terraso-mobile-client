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

import {useEffect, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {
  ActivityIndicator,
  Dimensions,
  Image,
  Pressable,
  StyleSheet,
} from 'react-native';

import {Buffer} from '@craftzdog/react-native-buffer';
import {encode} from 'jpeg-js';

import {Fab} from 'terraso-mobile-client/components/buttons/Fab';
import {Icon} from 'terraso-mobile-client/components/icons/Icon';
import {
  Box,
  Column,
  Heading,
  Row,
  Text,
} from 'terraso-mobile-client/components/NativeBaseAdapters';
import {SafeScrollViewWithFab} from 'terraso-mobile-client/components/safeview/SafeScrollViewWithFab';
import {linearToSrgb255} from 'terraso-mobile-client/model/color/colorDetection';
import {
  bucketDisplayRgb,
  defaultKept,
  keptAverageLinear,
  maskRgba,
  type RoiHistogram,
} from 'terraso-mobile-client/model/color/dominantHistogram';
import type {LinearRgb} from 'terraso-mobile-client/model/rawColor/types';
import {AppBar} from 'terraso-mobile-client/navigation/components/AppBar';
import {ScreenScaffold} from 'terraso-mobile-client/screens/ScreenScaffold';

// jpeg-js's ENCODER references a global `Buffer` (Node), which React Native
// doesn't provide — without this the editor crashes with "Property 'Buffer'
// doesn't exist". Point it at the RN buffer polyfill the app already uses.
const g = globalThis as {Buffer?: unknown};
if (typeof g.Buffer === 'undefined') {
  g.Buffer = Buffer;
}

const css = (rgb: [number, number, number]) =>
  `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;

const linearCss = (c: LinearRgb) =>
  css([linearToSrgb255(c.r), linearToSrgb255(c.g), linearToSrgb255(c.b)]);

const maskedDataUri = (
  hist: RoiHistogram,
  kept: ReadonlySet<number>,
): string => {
  const {width, height} = hist.preview;
  const rgba = maskRgba(hist.preview, kept);
  const {data} = encode({data: rgba, width, height}, 85);
  return `data:image/jpeg;base64,${Buffer.from(data).toString('base64')}`;
};

type Props = {
  title: string;
  // Produces the ROI's median-cut histogram. DNG uses the native full-res
  // palette (fast); other formats decode + median-cut in JS. Either way the
  // RoiHistogram shape consumed here is identical.
  loadHistogram: () => Promise<RoiHistogram>;
  // When provided, an edit badge on the preview jumps to the ROI crop editor so
  // the user can re-select the region without leaving for the review screen.
  onEditRoi?: () => void;
  onDone: (color: LinearRgb) => void;
};

/**
 * Dominant-colour editor. Shows the crop's median-cut palette as a histogram;
 * the user checks/unchecks buckets (the darkest is unchecked by default when it
 * looks like shadow). The preview image whitens every unchecked bucket's pixels
 * live, and the result swatch is the true linear mean of the kept pixels. OK
 * returns that colour as this ROI's measured colour.
 */
export const DominantColorEditor = ({
  title,
  loadHistogram,
  onEditRoi,
  onDone,
}: Props) => {
  const {t} = useTranslation();
  const [hist, setHist] = useState<RoiHistogram | null>(null);
  const [kept, setKept] = useState<Set<number>>(new Set());

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      const t0 = Date.now();
      loadHistogram()
        .then(h => {
          if (cancelled) {
            return;
          }
          // TEMP debug timing + full histogram dump. Remove once the perf +
          // palette behaviour are settled. The buckets are the COMPLETE
          // median-cut partition (every pixel is in exactly one), so counts
          // sum to the pixel total and percentages to ~100 (±rounding). A dark
          // crack/shadow that doesn't appear as its own bucket has been merged
          // into the nearest bucket rather than dropped.
          const total = h.buckets.reduce((s, b) => s + b.count, 0);
          console.log(
            `[histogramDebug] load=${Date.now() - t0}ms buckets=${h.buckets.length} ` +
              `total=${total}px`,
          );
          h.buckets.forEach((b, i) => {
            const [dr, dg, db] = bucketDisplayRgb(b);
            const pct = total > 0 ? (100 * b.count) / total : 0;
            console.log(
              `[histogramDebug] #${i} rgb(${dr},${dg},${db}) ` +
                `lin(${b.mean.r.toFixed(3)},${b.mean.g.toFixed(3)},${b.mean.b.toFixed(3)}) ` +
                `count=${b.count} ${pct.toFixed(2)}%`,
            );
          });
          setHist(h);
          setKept(defaultKept(h.buckets));
        })
        .catch(err => {
          if (!cancelled) {
            console.warn('[dominantEditor] histogram failed', err);
          }
        });
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [loadHistogram]);

  const maskedUri = useMemo(
    () => (hist ? maskedDataUri(hist, kept) : undefined),
    [hist, kept],
  );

  const resultLinear = useMemo(
    () => (hist ? keptAverageLinear(hist.buckets, kept) : null),
    [hist, kept],
  );

  const toggle = (i: number) =>
    setKept(prev => {
      const next = new Set(prev);
      if (next.has(i)) {
        next.delete(i);
      } else {
        next.add(i);
      }
      return next;
    });

  const maxCount = hist?.buckets[0]?.count ?? 1;
  const totalCount = hist ? hist.buckets.reduce((n, b) => n + b.count, 0) : 0;

  // Row display order: the dominant bucket (#0) stays on top, the rest are
  // ordered by how far their colour is from #0 (nearest first), so off-tones
  // (cracks/shadow) sink to the bottom. This is purely presentational — the
  // underlying bucket indices (kept-set, mask, kept-average) are unchanged.
  const displayOrder = useMemo<number[]>(() => {
    if (!hist) {
      return [];
    }
    const buckets = hist.buckets;
    if (buckets.length <= 1) {
      return buckets.map((_, i) => i);
    }
    const [r0, g0, b0] = bucketDisplayRgb(buckets[0]);
    const distFrom0 = (i: number): number => {
      const [r1, g1, b1] = bucketDisplayRgb(buckets[i]);
      return (r1 - r0) ** 2 + (g1 - g0) ** 2 + (b1 - b0) ** 2;
    };
    const rest = buckets.map((_, i) => i).slice(1);
    rest.sort((a, b) => distFrom0(a) - distFrom0(b));
    return [0, ...rest];
  }, [hist]);

  return (
    <ScreenScaffold AppBar={<AppBar title={title} />}>
      <SafeScrollViewWithFab>
        {hist && resultLinear ? (
          <Column padding="md" space="md">
            <Box alignSelf="center" style={styles.previewBox}>
              <Image
                source={{uri: maskedUri}}
                resizeMode="contain"
                style={styles.previewImg}
              />
              {onEditRoi && (
                <Pressable
                  onPress={onEditRoi}
                  style={styles.editBadge}
                  hitSlop={8}
                  accessibilityRole="button">
                  <Icon name="edit" size={14} color="white" />
                </Pressable>
              )}
            </Box>

            <Heading variant="h6" bold>
              {t('colorCamera.editor.colors')}
            </Heading>
            <Column space="sm">
              {displayOrder.map(i => {
                const bk = hist.buckets[i];
                const on = kept.has(i);
                return (
                  <Pressable key={i} onPress={() => toggle(i)}>
                    <Row alignItems="center" space="sm">
                      <Icon
                        name={on ? 'check-box' : 'check-box-outline-blank'}
                        color={on ? 'primary.main' : 'action.active'}
                      />
                      <Box
                        height="24px"
                        width={`${Math.max(6, (bk.count / maxCount) * 70)}%`}
                        borderWidth="1px"
                        borderColor="grey.500"
                        bg={css(bucketDisplayRgb(bk))}
                      />
                      <Text variant="body2">
                        {totalCount
                          ? `${Math.round((bk.count / totalCount) * 100)}%`
                          : ''}
                      </Text>
                    </Row>
                  </Pressable>
                );
              })}
            </Column>

            <Text variant="body1-strong">{t('colorCamera.editor.result')}</Text>
            <Box
              height="48px"
              borderWidth="1px"
              borderColor="grey.500"
              borderRadius="md"
              bg={linearCss(resultLinear)}
            />
          </Column>
        ) : (
          <Row justifyContent="center" padding="xl">
            <ActivityIndicator size="large" />
          </Row>
        )}
      </SafeScrollViewWithFab>
      <Fab
        label={t('general.done')}
        leftIcon="check"
        disabled={!resultLinear}
        onPress={() => resultLinear && onDone(resultLinear)}
      />
    </ScreenScaffold>
  );
};

// Definite square so the (square) ROI preview fills it exactly — keeps the edit
// badge pinned to the real image corner (percentage + aspectRatio sizing left
// the badge floating in the letterbox).
const PREVIEW_SIZE = Math.min(Dimensions.get('window').width - 48, 320);

const styles = StyleSheet.create({
  previewBox: {
    width: PREVIEW_SIZE,
    height: PREVIEW_SIZE,
  },
  previewImg: {
    width: '100%',
    height: '100%',
  },
  editBadge: {
    position: 'absolute',
    top: 4,
    right: 4,
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderRadius: 999,
    padding: 5,
  },
});
