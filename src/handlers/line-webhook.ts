import { webhook, messagingApi } from '@line/bot-sdk';
import { getLineClient } from '../services/line-client.js';
import { query } from '../db/index.js';
import { env, getAppBaseUrl } from '../config/env.js';
import { parseDriverRegistrationText } from '../services/driver-parser.js';
import { parseCustomerOrderMessage, ParsedCustomerOrder } from '../services/order-parser.js';
import {
  detectAmbiguousPickupLandmark,
  setPendingClarification,
  getPendingClarification,
  clearPendingClarification,
  mergePickupWithClarification,
  createPickupClarificationMessage,
} from '../services/pickup-clarification.js';
import {
  downloadAndStoreLineImage,
  forwardTripPhotoToPassenger,
  forwardTripPhotoToDriver,
} from '../services/trip-photo.js';
import { upsertDriver, getDriverById, addDriverCompensationPoint } from '../db/queries/drivers.js';
import {
  createDriverRegisterFlexMessage,
  createWelcomeServiceMessage,
  createCityRidePromptMessage,
  createAirportRidePromptMessage,
  createGroupDispatchOrderFlexMessage,
  createDriverOrderCardFlexMessage,
  createGroupOrderCancelledFlexMessage,
  createCustomerReservationStatusFlexMessage,
  CustomerReservationStatusItem,
  createDriverBoardedFareConfirmFlexMessage,
  createGroupOrderCompletedFlexMessage,
  createPassengerArrivalReplyFlexMessage,
} from '../services/flex-messages.js';
import { geocodeAddress } from '../services/google-maps.js';
import {
  createOrder,
  getActiveOrderByDriverId,
  getActiveOrderByCustomerId,
  getActiveOrdersByCustomerId,
  getActiveReservationOrdersByCustomerId,
  getScheduledOrdersByDriverId,
  getOrderById,
  updateOrderStatus,
  updateOrderNote,
  updateOrderPassengerCount,
  markDriverArrived,
  markReservationBroadcasted,
  acknowledgeReservationOrder,
  isDetailedDropoffAddress,
  getOrderDefaultFare,
  completeOrderWithFare,
  extractFixedRoute,
  getTodayOrders,
  Order,
} from '../db/queries/orders.js';
import { matchRegularCustomerRoute } from '../db/queries/regular-customers.js';
import {
  evaluateShortTripOnCompletion,
  notifyShortTripForVerification,
} from '../services/short-trip-verifier.js';
import {
  startCustomerChatSession,
  endCustomerChatSession,
  getCustomerChatOrderId,
  isCustomerInChatSession,
  getDriverChatOrderId,
  resolveOrderForCommunication,
  forwardMessageToDriver,
  forwardMessageToPassenger,
} from '../services/order-chat.js';
import { linkDriverRichMenu, syncUserRichMenuByRole } from '../services/rich-menu.js';
import { dispatchEngine } from '../app.js';
import { calculateFare } from '../services/fare-calculator.js';
import { isGroupAllowed, isAdminGroup, canRunAdminCommandInGroup } from '../services/group-whitelist.js';
import { recordObservedGroup } from '../services/observed-groups.js';
import { handleAdminGroupCommand, isManualTakeoverActive } from '../services/admin-control.js';
import { checkSilentQuestion, createSilentAlertForAdmin } from '../services/silent-questions.js';
import { aggregateDailyStats, createDailyReportFlexMessage, createTodayOrdersFlexMessage } from '../services/daily-reporter.js';
import {
  parseScheduledTimeString,
  isFutureReservation,
  extractScheduledTimeText,
  extractOrderMetadataFromNote,
  hasDriverAck,
  evaluateReservationDispatchAction,
} from '../services/reservation.js';
import {
  checkAndSendReservationReminders,
  reopenReservationOrder,
} from '../services/reservation-reminder.js';
import {
  SERVICE_AREA_LABEL,
  classifyCancelIntent,
  isPoliteAckMessage,
  isSecondCarRequest,
  markAllowSecondOrder,
  consumeAllowSecondOrder,
  isDuplicateOrderAddress,
  detectOutOfAreaInquiry,
  recordOutOfAreaReply,
  getRecentOutOfAreaReply,
  clearOutOfAreaReply,
  isExplicitUrgeTrigger,
  recordOrderUrge,
  clearOrderUrge,
  classifyAmbiguousWithClaude,
} from '../services/customer-intent.js';

type WebhookEvent = webhook.Event;

/**
 * 共用建單、估價、預約判定與司機群組派單廣播流程（直接建單與大地標追問補充完成皆呼叫此函式）
 */
async function dispatchCustomerOrderFromParsed(params: {
  lineClient: messagingApi.MessagingApiClient;
  replyToken: string;
  customerId?: string;
  parsedOrder: ParsedCustomerOrder;
  overridePickupAddress?: string;
  overridePickupCoords?: { lat: number; lng: number } | null;
}): Promise<void> {
  const { lineClient, replyToken, customerId, parsedOrder, overridePickupAddress, overridePickupCoords } = params;
  const pickupAddr = (overridePickupAddress || parsedOrder.pickupAddress || '').trim();
  const dropoffAddr = (parsedOrder.dropoffAddress || '').trim();
  const passengerCount = parsedOrder.passengerCount;
  const scheduledTimeText = parsedOrder.scheduledTimeText;
  const customerName = parsedOrder.customerName;
  const customerNote = parsedOrder.note;
  const serviceType = parsedOrder.serviceType;
  const luggage = parsedOrder.luggage;
  const flightNumber = parsedOrder.flightNumber;
  const airportTransferType = parsedOrder.airportTransferType;

  // 1. 立即回覆乘客：正在聯絡司機中，1 分鐘內將回覆
  await lineClient.replyMessage({
    replyToken,
    messages: [
      {
        type: 'text',
        text: serviceType === 'airport'
          ? '已收到您的機場預約需求，正在為您安排合適車型與司機，1 分鐘內將回覆 ✈️'
          : `已確認上車地點：${pickupAddr}\n正在聯絡司機中，1 分鐘內將回覆 🚕`,
      },
    ],
  });

  // 2. 非同步進行 Geocoding、建單與群組廣播 (不卡住 reply)
  (async () => {
    try {
      try {
        if (customerId && env.DATABASE_URL) {
          const displayName = customerName || 'LINE 乘客';
          await query(
            `INSERT INTO customers (line_user_id, display_name) VALUES ($1, $2) ON CONFLICT (line_user_id) DO UPDATE SET display_name = EXCLUDED.display_name WHERE customers.display_name = 'LINE 乘客' OR customers.display_name IS NULL;`,
            [customerId, displayName]
          );
        }
      } catch (cErr: any) {
        console.warn('[Line Webhook] Customer upsert warning:', cErr.message);
      }

      // 優先使用乘客傳送的 LINE 精準定位座標；否則呼叫 Geocoding
      const pickupGeo =
        overridePickupCoords && !isNaN(overridePickupCoords.lat) && !isNaN(overridePickupCoords.lng)
          ? { lat: overridePickupCoords.lat, lng: overridePickupCoords.lng, formattedAddress: pickupAddr }
          : await geocodeAddress(pickupAddr);

      // 常客固定上下車地點與固定金額判斷
      const matchedRegular = await matchRegularCustomerRoute({
        customerId,
        pickupAddress: pickupAddr,
        dropoffAddress: dropoffAddr,
      });

      const hasDetailedDropoff = isDetailedDropoffAddress(dropoffAddr);
      let fareResult: any = undefined;
      let dropoffGeo: any = null;
      let fixedRoute: string | null = null;

      if (matchedRegular) {
        if (dropoffAddr) {
          dropoffGeo = await geocodeAddress(dropoffAddr).catch(() => null);
        }
        fixedRoute = matchedRegular.fixed_route || null;
        fareResult = {
          estimatedFare: matchedRegular.fixed_fare,
          distanceKm: 0,
          fareBreakdown: fixedRoute
            ? `常客固定金額｜固定路線：${fixedRoute}`
            : '常客固定金額',
        };
        console.log(
          `[Line Webhook] 🌟 命中常客固定路線 (${matchedRegular.customer_name}): 固定車資 $${matchedRegular.fixed_fare}, 固定路線: ${fixedRoute || '無'}`
        );
      } else if (hasDetailedDropoff) {
        dropoffGeo = await geocodeAddress(dropoffAddr);
        fareResult = calculateFare(
          serviceType,
          pickupGeo.lat, pickupGeo.lng,
          dropoffGeo.lat, dropoffGeo.lng
        );
        console.log(`[Line Webhook] 預估車資(${serviceType}): $${fareResult.estimatedFare} (${fareResult.distanceKm}km, ${fareResult.fareBreakdown})`);
      } else {
        console.log('[Line Webhook] 乘客未提供詳細下車地址，接單不顯示金額，待司機回報下車時必填');
      }

      // 解析乘車時間：沒填或距離現在 <= 30 分鐘一律判定為即時單；僅 > 30 分鐘才視為預約單
      const parsedReservation = parseScheduledTimeString(scheduledTimeText);
      const isReservation = Boolean(parsedReservation?.isReservation);
      const scheduledDate = isReservation ? (parsedReservation?.date || null) : null;
      const effectiveScheduledText = isReservation
        ? (parsedReservation?.formattedText || scheduledTimeText)
        : undefined;

      // 組合訂單備註（即時單絕不寫入 scheduled_time 與「預約時間:」）
      const noteParts: string[] = [];
      if (serviceType === 'airport') {
        noteParts.push(`✈️ 機場預約${airportTransferType ? `(${airportTransferType})` : ''}`);
      }
      if (flightNumber) noteParts.push(`航班: ${flightNumber}`);
      if (luggage) noteParts.push(`🧳 行李: ${luggage}`);
      if (customerName) noteParts.push(`乘客: ${customerName}`);
      if (isReservation && effectiveScheduledText) {
        noteParts.push(`預約時間: ${effectiveScheduledText}`);
      }
      if (customerNote) noteParts.push(`備註: ${customerNote}`);
      const finalOrderNote = noteParts.length > 0 ? noteParts.join(' | ') : undefined;

      const newOrder = await createOrder({
        customer_id: customerId || 'UNKNOWN_CUSTOMER',
        service_type: serviceType,
        pickup_address: pickupAddr,
        pickup_lat: pickupGeo.lat,
        pickup_lng: pickupGeo.lng,
        dropoff_address: dropoffAddr || undefined,
        dropoff_lat: dropoffGeo ? dropoffGeo.lat : undefined,
        dropoff_lng: dropoffGeo ? dropoffGeo.lng : undefined,
        passenger_count: passengerCount || 1,
        scheduled_time: scheduledDate,
        distance_km: fareResult && fareResult.distanceKm ? fareResult.distanceKm : undefined,
        fare: fareResult ? fareResult.estimatedFare : undefined,
        fixed_route: fixedRoute || undefined,
        note: finalOrderNote,
      });

      console.log(`[Line Webhook] 訂單 ${newOrder.id} 建立成功！(類型: ${serviceType}, 預約單: ${isReservation}, 行李: ${luggage || '無'})`);

      const bidUrl = env.LIFF_ID
        ? `https://liff.line.me/${env.LIFF_ID}/driver/bid?orderId=${newOrder.id}`
        : `${getAppBaseUrl()}/driver/bid?orderId=${newOrder.id}`;
      const shortTripUrl = env.LIFF_ID
        ? `https://liff.line.me/${env.LIFF_ID}/driver/short-trip?orderId=${newOrder.id}`
        : `${getAppBaseUrl()}/driver/short-trip?orderId=${newOrder.id}`;

      const reservationAction = isReservation
        ? evaluateReservationDispatchAction(newOrder)
        : 'immediate';

      if (isReservation && reservationAction === 'wait_for_10h') {
        console.log(
          `[Line Webhook] 📅 預約單 ${newOrder.id} 距離上車時間 (${effectiveScheduledText}) 超過 10 小時，已排入系統排程，將於上車前 10 小時自動在聊天室跳出派單 Flex Message！`
        );
      } else {
        await markReservationBroadcasted(newOrder.id);

        const targetGroupId = env.DRIVER_GROUP_ID || 'C5179346ac8b2f3312cabe051ca818355';
        if (targetGroupId) {
          const dispatchFlex = createGroupDispatchOrderFlexMessage({
            orderId: newOrder.id,
            pickupAddress: pickupAddr,
            dropoffAddress: dropoffAddr || undefined,
            passengerCount: passengerCount || 1,
            scheduledTimeText: effectiveScheduledText,
            isReservation: isReservation,
            serviceType: serviceType,
            luggage: luggage,
            flightNumber: flightNumber,
            airportTransferType: airportTransferType,
            note: customerNote,
            estimatedFare: fareResult ? fareResult.estimatedFare : undefined,
            fareBreakdown: fareResult ? fareResult.fareBreakdown : undefined,
            distanceKm: fareResult ? fareResult.distanceKm : undefined,
            fixedRoute: fixedRoute || extractFixedRoute(newOrder),
            bidUrl,
            shortTripUrl: !dropoffAddr ? shortTripUrl : undefined,
          });

          await lineClient.pushMessage({
            to: targetGroupId,
            messages: [dispatchFlex],
          });
          console.log(`[Line Webhook] 成功向司機群組 ${targetGroupId} 廣播派單卡片！`);
        }

        await dispatchEngine.startDispatch(newOrder.id, 30);
      }
    } catch (dispatchErr: any) {
      console.error('[Line Webhook] 派單建立廣播失敗:', dispatchErr);
    }
  })();
}

export async function handleLineEvents(events: WebhookEvent[]) {
  const lineClient = getLineClient();

  for (const event of events) {
    try {
      console.log(`[LINE Webhook] Event Type: ${event.type}`);

      // 靜默記錄任何來自群組的事件（供管理員於後台查詢 Group ID，絕不在群組內發言）
      if (event.source && event.source.type === 'group' && event.source.groupId) {
        recordObservedGroup(event.source.groupId, {
          eventType: event.type,
          lineClient,
        }).catch(() => { });
      }

      // 取得註冊 LIFF 網址
      const registerUrl = env.LIFF_ID
        ? `https://liff.line.me/${env.LIFF_ID}/driver/register`
        : `${getAppBaseUrl()}/driver/register`;

      // ==========================================
      // A. 處理 Postback 事件 (例如點擊「修改已登記資料」)
      // ==========================================
      if (event.type === 'postback') {
        const replyToken = 'replyToken' in event ? event.replyToken : undefined;
        if (!replyToken) continue;
        const data = event.postback.data;
        const senderUserId = event.source?.userId;

        if (data === 'action=check_or_edit_driver') {
          if (!senderUserId) {
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '⚠️ 無法取得您的 LINE User ID，請確認是否已加官方帳號為好友或直接點擊「填寫登記資料」。' }],
            });
            continue;
          }

          // 查詢資料庫中是否有該司機
          const driver = await getDriverById(senderUserId);

          if (!driver || !driver.registered) {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `⚠️ 系統查無您的司機登記紀錄。\n\n請您先點擊下方連結完成初次登記：\n${registerUrl}`,
                },
              ],
            });
          } else {
            // 已有資料，提示目前登記內容並提供修改頁面
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `📋 您目前登記的資料如下：\n\n👤 駕駛姓名：${driver.display_name || '未填'}\n🔢 車牌號碼：${driver.plate_number || '未填'}\n🎨 車輛顏色：${driver.car_color || '未填'}\n🚙 車輛廠牌：${driver.car_brand || '未填'}\n📞 聯絡電話：${driver.phone || '未填'}\n\n若需修改，請點擊下方專屬頁面直接更新：\n${registerUrl}`,
                },
              ],
            });
          }
          continue;
        }

        if (data === 'action=service_select&service=city_ride') {
          if (await isManualTakeoverActive()) {
            console.log('🛑 [Manual Takeover] 人工接管中，略過市區叫車引導回覆');
            continue;
          }
          await lineClient.replyMessage({
            replyToken,
            messages: [createCityRidePromptMessage()],
          });
          continue;
        }

        if (data === 'action=service_select&service=airport_ride') {
          if (await isManualTakeoverActive()) {
            console.log('🛑 [Manual Takeover] 人工接管中，略過機場接送引導回覆');
            continue;
          }
          await lineClient.replyMessage({
            replyToken,
            messages: [createAirportRidePromptMessage()],
          });
          continue;
        }

        // 乘客在「司機取消通知」Flex 點擊「以相同條件重新叫車」
        if (data.startsWith('action=rebook_cancelled_order')) {
          const params = new URLSearchParams(data);
          const origOrderId = params.get('orderId') || '';
          const origOrder = origOrderId ? await getOrderById(origOrderId) : undefined;

          if (!origOrder) {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: '⚠️ 找不到原訂單資料，請直接輸入您的上車與下車地點，我們立即為您重新叫車！🚕',
                },
              ],
            });
            continue;
          }

          const customerId = senderUserId || origOrder.customer_id;

          // 防呆：若乘客剛已重新送出相同上車地點之等待中訂單，避免連點重複建單
          const existingWaiting = customerId
            ? (await getActiveOrdersByCustomerId(customerId)).find(
                (o) =>
                  ['pending', 'dispatching'].includes(o.status) &&
                  o.pickup_address === origOrder.pickup_address
              )
            : undefined;
          if (existingWaiting) {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `🚕 您已重新送出相同條件的叫車訂單（#${existingWaiting.id.slice(-4)}），系統正在優先為您媒合附近司機，請稍候！`,
                },
              ],
            });
            continue;
          }

          const cleanedBaseNote = (origOrder.note || '')
            .replace(/\[司機取消罰款:[^\]]*\]/g, '')
            .replace(/\[DRIVER_ARRIVED\]/g, '')
            .replace(/\[REMINDER_SENT\]/g, '')
            .replace(/\[RESERVATION_BROADCASTED[^\]]*\]/g, '')
            .replace(/\[AWAITING_DRIVER_ACK[^\]]*\]/g, '')
            .replace(/\[DRIVER_ACKED[^\]]*\]/g, '')
            .trim();
          const rebookNote = `${cleanedBaseNote} [重新叫車補償資格]`.trim();
          const isRes = isFutureReservation(origOrder);
          const scheduledTimeText = extractScheduledTimeText(origOrder);

          const newOrder = await createOrder({
            customer_id: customerId || 'UNKNOWN_CUSTOMER',
            service_type: origOrder.service_type || 'city',
            pickup_address: origOrder.pickup_address,
            pickup_lat: origOrder.pickup_lat ?? undefined,
            pickup_lng: origOrder.pickup_lng ?? undefined,
            dropoff_address: origOrder.dropoff_address || undefined,
            dropoff_lat: origOrder.dropoff_lat ?? undefined,
            dropoff_lng: origOrder.dropoff_lng ?? undefined,
            passenger_count: origOrder.passenger_count || 1,
            scheduled_time: origOrder.scheduled_time || null,
            region: origOrder.region || null,
            note: rebookNote,
            fixed_route: extractFixedRoute(origOrder),
            distance_km: origOrder.distance_km ?? null,
            fare: origOrder.fare ?? null,
          });

          const groupId = env.DRIVER_GROUP_ID;
          const bidUrl = env.LIFF_ID
            ? `https://liff.line.me/${env.LIFF_ID}/driver/bid?orderId=${encodeURIComponent(newOrder.id)}`
            : `${getAppBaseUrl()}/driver/bid?orderId=${encodeURIComponent(newOrder.id)}`;
          const metadata = extractOrderMetadataFromNote(newOrder.note);

          if (groupId) {
            try {
              const dispatchFlex = createGroupDispatchOrderFlexMessage({
                orderId: newOrder.id,
                pickupAddress: newOrder.pickup_address,
                dropoffAddress: newOrder.dropoff_address,
                passengerCount: newOrder.passenger_count,
                scheduledTimeText: scheduledTimeText || undefined,
                isReservation: isRes,
                isUrgent: !isRes,
                serviceType: newOrder.service_type,
                luggage: metadata.luggage,
                flightNumber: metadata.flightNumber,
                airportTransferType: metadata.airportTransferType,
                note: rebookNote,
                estimatedFare: newOrder.fare ?? undefined,
                distanceKm: newOrder.distance_km ?? undefined,
                fixedRoute: extractFixedRoute(newOrder),
                bidUrl,
              });
              await lineClient.pushMessage({
                to: groupId,
                messages: [dispatchFlex],
              });
            } catch (pushErr: any) {
              console.warn('[Rebook Cancelled Order] 推播司機群組失敗:', pushErr.message);
            }
          }

          if (isRes) {
            await markReservationBroadcasted(newOrder.id);
          } else {
            dispatchEngine.startDispatch(newOrder.id).catch((e: any) => {
              console.warn('[Rebook Cancelled Order] startDispatch 失敗:', e.message);
            });
          }

          await lineClient.replyMessage({
            replyToken,
            messages: [
              {
                type: 'text',
                text: `✅【已以相同條件重新叫車】\n\n🟢 上車：${newOrder.pickup_address}\n🔴 下車：${newOrder.dropoff_address || '上車後告知'}${scheduledTimeText ? `\n📅 預約時間：${scheduledTimeText}` : ''}\n🎁 已附帶本次取消補償資格（條件待訂）\n\n系統已為您優先派單至司機群組，媒合成功將立即通知您！🚕`,
              },
            ],
          });
          continue;
        }

        // 乘客在「司機取消通知」Flex 點擊「暫時不用」
        if (data.startsWith('action=dismiss_rebook')) {
          await lineClient.replyMessage({
            replyToken,
            messages: [
              {
                type: 'text',
                text: '好的，已了解！本次取消補償資格已為您保留（方案與條件待訂），之後隨時傳送上車地點即可為您叫車 🚕',
              },
            ],
          });
          continue;
        }

        // 乘客在大地標追問點擊「周圍路名 / 出入口」選項
        if (data.startsWith('action=clarify_pickup&') || data === 'action=clarify_pickup_skip' || data === 'action=clarify_pickup_type') {
          if (data === 'action=clarify_pickup_type') {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: '✍️ 請直接打字告訴我您靠近哪一側、哪條路或明顯地標／超商，系統收到後立即為您派車！',
                },
              ],
            });
            continue;
          }

          if (!senderUserId) continue;
          const draft = getPendingClarification(senderUserId);
          if (!draft) {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: '⚠️ 這筆叫車草稿已逾時或已完成，請直接重新輸入您的上車與下車地點即可叫車！🚕',
                },
              ],
            });
            continue;
          }

          clearPendingClarification(senderUserId);
          let finalPickup = draft.parsedOrder.pickupAddress;
          if (data.startsWith('action=clarify_pickup&')) {
            const params = new URLSearchParams(data);
            const detail = params.get('detail') || '';
            if (detail) {
              finalPickup = mergePickupWithClarification(draft.parsedOrder.pickupAddress, detail);
            }
          }

          await dispatchCustomerOrderFromParsed({
            lineClient,
            replyToken,
            customerId: senderUserId,
            parsedOrder: draft.parsedOrder,
            overridePickupAddress: finalPickup,
          });
          continue;
        }

        // 司機點擊預約單「✅ 我知道了」確認按鈕
        if (data.startsWith('action=ack_reservation')) {
          const params = new URLSearchParams(data);
          const ackOrderId = params.get('orderId') || '';
          if (!ackOrderId) continue;

          const ackRes = await acknowledgeReservationOrder(ackOrderId, senderUserId);
          if (!ackRes.success) {
            if (ackRes.reason === 'not_winner') {
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `⚠️ 此筆預約單（#${ackOrderId.slice(-4)}）是由其他司機夥伴承接，僅接單司機本人可點擊「我知道了」確認喔！`,
                  },
                ],
              });
            } else {
              await lineClient.replyMessage({
                replyToken,
                messages: [{ type: 'text', text: '⚠️ 找不到該筆預約訂單或已結束。' }],
              });
            }
            continue;
          }

          const scheduledText = ackRes.order ? extractScheduledTimeText(ackRes.order) : '';
          await lineClient.replyMessage({
            replyToken,
            messages: [
              {
                type: 'text',
                text: `✅【已收到「我知道了」確認】\n您已確認承接預約訂單 #${ackOrderId.slice(-4)}（預約時間：${scheduledText}）。\n系統將於預約單前 1 小時，在您的 1:1 官方帳號通知您前往上車地點載客（並附完整訂單資訊 Flex Message）！🚖`,
              },
            ],
          });

          // 若預約時間已進入前 1 小時內，立即觸發檢查發送出車通知
          checkAndSendReservationReminders().catch(() => { });
          continue;
        }

        // 管理員點擊「🔄 重啟預約單」按鈕（針對超過 1 小時未按我知道了之預約單）
        if (data.startsWith('action=admin_reopen_reservation')) {
          const params = new URLSearchParams(data);
          const reopenOrderId = params.get('orderId') || '';
          if (!reopenOrderId) continue;

          const reopenRes = await reopenReservationOrder(reopenOrderId);
          if (!reopenRes.success) {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `⚠️ 無法重啟預約單 #${reopenOrderId.slice(-4)}：${reopenRes.error}`,
                },
              ],
            });
            continue;
          }

          await lineClient.replyMessage({
            replyToken,
            messages: [
              {
                type: 'text',
                text: `🔄【已重啟預約單 #${reopenOrderId.slice(-4)}】\n已解除原司機指派並重新於司機群組廣播派單，尋找其他司機處理！`,
              },
            ],
          });
          continue;
        }

        // 司機點擊「確認金額並回報」按鈕：視同回報結單，並傳送至 chatroom 群組顯示訂單已完結與金額
        if (data.startsWith('action=confirm_fare_complete')) {
          const params = new URLSearchParams(data);
          const completeOrderId = params.get('orderId') || '';
          const rawFare = params.get('fare');
          if (!completeOrderId) continue;

          const existingOrder = await getOrderById(completeOrderId);
          if (!existingOrder) {
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '⚠️ 找不到該筆訂單。' }],
            });
            continue;
          }

          if (senderUserId && existingOrder.driver_id && existingOrder.driver_id !== senderUserId) {
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '⚠️ 僅本筆訂單之接單司機可回報結單。' }],
            });
            continue;
          }

          const finalFare = rawFare && Number(rawFare) > 0
            ? Math.round(Number(rawFare))
            : getOrderDefaultFare(existingOrder);

          if (finalFare === null || finalFare <= 0) {
            const requiredFareCard = createDriverBoardedFareConfirmFlexMessage({
              orderId: existingOrder.id,
              pickupAddress: existingOrder.pickup_address,
              dropoffAddress: existingOrder.dropoff_address,
              passengerCount: existingOrder.passenger_count || 1,
              fare: null,
            });
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: '⚠️ 此筆訂單乘客未提供詳細下車地址，回報下車時「填寫金額」為必填！請點選下方按鈕填寫本趟實際金額以完成結單回報：',
                },
                requiredFareCard,
              ],
            });
            continue;
          }

          const completedOrder = await completeOrderWithFare(completeOrderId, finalFare);
          if (!completedOrder) continue;

          if (completedOrder.customer_id && getCustomerChatOrderId(completedOrder.customer_id) === completedOrder.id) {
            endCustomerChatSession(completedOrder.customer_id);
          }

          const effectiveDriverId = completedOrder.driver_id || senderUserId || 'UNKNOWN_DRIVER';
          const driverProfile = effectiveDriverId !== 'UNKNOWN_DRIVER'
            ? await getDriverById(effectiveDriverId)
            : null;
          const driverName = driverProfile?.display_name || '司機夥伴';

          // 偵測上車地點與下車地點距離，若小於 5 公里即算短程單
          const shortTripEval = await evaluateShortTripOnCompletion({
            order: completedOrder,
          });

          // 1. 推播至司機群組 (chatroom)：這筆訂單已完結，並顯示金額
          const targetGroupId = env.DRIVER_GROUP_ID || 'C5179346ac8b2f3312cabe051ca818355';
          if (targetGroupId) {
            try {
              const groupCompletedFlex = createGroupOrderCompletedFlexMessage({
                orderId: completedOrder.id,
                driverName,
                pickupAddress: completedOrder.pickup_address,
                dropoffAddress: completedOrder.dropoff_address,
                fare: finalFare,
                isAdjusted: false,
              });
              await lineClient.pushMessage({
                to: targetGroupId,
                messages: [groupCompletedFlex],
              });
              console.log(`[Confirm Fare Complete] ✅ 已向司機群組推播訂單 #${completedOrder.id.slice(-4)} 完結與金額 $${finalFare}`);
            } catch (gErr: any) {
              console.warn('[Confirm Fare Complete] 推播司機群組結單失敗:', gErr.message);
            }
          }

          // 2. 回覆司機 1:1 OA 結單確認（依需求，結單金額回報無須推播客人的 1:1 OA；若偵測為短程單，附上短程單提示 Flex Message 並發送管理群組核實 Flex Message）
          const replyMessages: messagingApi.Message[] = [
            {
              type: 'text',
              text: `🎉【訂單已完結並回報群組】\n\n🧾 訂單編號：#${completedOrder.id.slice(-4)}\n🟢 上車：${completedOrder.pickup_address}\n🔴 下車：${completedOrder.dropoff_address || '乘客指定地點'}\n💰 結單金額：$${finalFare}\n\n已同步將完結與金額回報至聊天室群組！辛苦司機夥伴了，祝行車平安！🚖`,
            },
          ];

          if (shortTripEval.isShortTrip && shortTripEval.dropoffAddress && shortTripEval.distanceKm !== null) {
            const { driverFlex } = await notifyShortTripForVerification({
              order: completedOrder,
              driverId: effectiveDriverId,
              driverName,
              dropoffAddress: shortTripEval.dropoffAddress,
              distanceKm: shortTripEval.distanceKm,
              fare: finalFare,
              pushToDriver: false,
            });
            replyMessages.push(driverFlex);
          }

          await lineClient.replyMessage({
            replyToken,
            messages: replyMessages,
          });
          continue;
        }

        // 管理員於管理群組點擊「核實通過 / 駁回」短程單補單點數
        if (data.startsWith('action=admin_verify_short_trip')) {
          const params = new URLSearchParams(data);
          const verifyOrderId = params.get('orderId') || '';
          const verifyDriverId = params.get('driverId') || '';
          const approved = params.get('approved') === '1';
          if (!verifyOrderId || !verifyDriverId) continue;

          const targetOrder = await getOrderById(verifyOrderId);
          if (
            targetOrder?.note?.includes('[SHORT_TRIP_VERIFIED]') ||
            targetOrder?.note?.includes('[SHORT_TRIP_REJECTED]')
          ) {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `ℹ️ 短程單 #${verifyOrderId.slice(-4)} 先前已由管理員完成核實處理，無須重複操作。`,
                },
              ],
            });
            continue;
          }

          const driverProfile = await getDriverById(verifyDriverId);
          const driverName = driverProfile?.display_name || '司機夥伴';

          if (approved) {
            const newPoints = await addDriverCompensationPoint(verifyDriverId, 1);
            if (targetOrder) {
              const nextNote = `${targetOrder.note || ''} [SHORT_TRIP_VERIFIED]`.trim();
              targetOrder.note = nextNote;
              await updateOrderNote(verifyOrderId, nextNote);
            }

            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `✅【短程單核實通過】\n訂單 #${verifyOrderId.slice(-4)} 已核實為短程單，系統已為司機【${driverName}】發放 +1 點補單點數（目前可用：${newPoints} 點）！`,
                },
              ],
            });

            if (!verifyDriverId.startsWith('DEV_DRIVER_')) {
              try {
                await lineClient.pushMessage({
                  to: verifyDriverId,
                  messages: [
                    {
                      type: 'text',
                      text: `🎁【短程單核實通過・獲得補單點數】\n管理員已核實您的短程單（訂單 #${verifyOrderId.slice(-4)}），系統已為您發放 +1 點【補單點數】（目前可用：${newPoints} 點）！\n下次接單時勾選「使用補單點數」，喊單當下即可立即結單中單，不用再等 30 秒規則！🚖`,
                    },
                  ],
                });
              } catch (dErr: any) {
                console.warn('[Admin Verify Short Trip] 推播司機補單點數通知失敗:', dErr.message);
              }
            }
          } else {
            if (targetOrder) {
              const nextNote = `${targetOrder.note || ''} [SHORT_TRIP_REJECTED]`.trim();
              targetOrder.note = nextNote;
              await updateOrderNote(verifyOrderId, nextNote);
            }

            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `❌【已駁回短程單 #${verifyOrderId.slice(-4)}】\n本筆訂單不發放補單點數。`,
                },
              ],
            });
          }
          continue;
        }
      }

      // ==========================================
      // B. 處理加好友 / 追蹤事件 (follow) ➔ 發送歡迎詞與 6 大服務 Quick Reply
      // ==========================================
      if (event.type === 'follow') {
        const replyToken = 'replyToken' in event ? event.replyToken : undefined;
        if (!replyToken) continue;
        const followerUserId = event.source?.userId;
        console.log(`🎉 [LINE Follow] 有新使用者加入官方帳號好友！userId: ${followerUserId}`);

        // 自動連線資料庫判斷身份並指派對應 Rich Menu (司機 vs 乘客)
        if (followerUserId) {
          syncUserRichMenuByRole(followerUserId).catch((rmErr) => {
            console.warn('[LINE Follow] 自動同步 Rich Menu 失敗:', rmErr.message);
          });
        }

        if (await isManualTakeoverActive()) {
          console.log('🛑 [Manual Takeover] 人工接管中（自動回覆關閉），略過加好友自動歡迎詞');
          continue;
        }

        await lineClient.replyMessage({
          replyToken,
          messages: [createWelcomeServiceMessage()],
        });
        continue;
      }

      // ==========================================
      // C. 處理新成員加入群組事件 (memberJoined)
      // ==========================================
      if (event.type === 'memberJoined' && event.source && event.source.type === 'group') {
        const groupSource = event.source as webhook.GroupSource;
        const replyToken = 'replyToken' in event ? event.replyToken : undefined;
        if (!replyToken) continue;

        if (!isGroupAllowed(groupSource.groupId)) {
          console.log(`🔇 [LINE Member Joined] 未授權群組 ${groupSource.groupId}，保持靜默不發言`);
          continue;
        }

        if (await isManualTakeoverActive()) {
          console.log(`🛑 [Manual Takeover] 人工接管中（自動回覆關閉），略過群組新成員歡迎登記卡片`);
          continue;
        }

        const joinedMembers = event.joined.members || [];
        console.log(`👋 [LINE Member Joined] 有 ${joinedMembers.length} 位新成員加入群組: ${groupSource.groupId}`);

        await lineClient.replyMessage({
          replyToken,
          messages: [
            createDriverRegisterFlexMessage(registerUrl),
          ],
        });
        continue;
      }

      // ==========================================
      // C. 處理 OA 本身被加入群組事件 (join) — 靜默紀錄 Group ID，絕不在群組發任何訊息
      // ==========================================
      if (event.type === 'join' && event.source && event.source.type === 'group') {
        const groupSource = event.source as webhook.GroupSource;
        const groupId = groupSource.groupId;
        const isAllowed = isGroupAllowed(groupId);
        const recorded = await recordObservedGroup(groupId, {
          eventType: 'join',
          lineClient,
        });

        console.log(
          `🔇 [LINE Group Join] OA 已靜默加入群組 | GroupId: ${groupId} | 名稱: ${recorded.groupName || '(未知)'} | 白名單: ${isAllowed}`
        );

        if (isAllowed) {
          try {
            await query(
              `INSERT INTO driver_groups (group_id, name, created_at)
               VALUES ($1, $2, now())
               ON CONFLICT (group_id) DO NOTHING`,
              [groupId, recorded.groupName || '司機接單群組']
            );
          } catch (dbErr: any) {
            console.warn(`[DB] 記錄群組提示: ${dbErr.message}`);
          }
        }

        // 不在群組發任何訊息也不退群：
        // - 未授權群組所有訊息會由白名單機制靜默忽略
        // - 管理員可透過後台查詢 Group ID 並補進 Railway 環境變數，無須二次拉入群組
        continue;
      }

      // ==========================================
      // D. 處理文字訊息
      // ==========================================
      if (event.type === 'message' && event.message.type === 'text' && event.source) {
        const text = event.message.text.trim();
        const replyToken = 'replyToken' in event ? event.replyToken : undefined;
        if (!replyToken) continue;

        const senderUserId = event.source.userId;

        // 若訊息來自群組，檢查群組是否在允許白名單中
        if (event.source.type === 'group') {
          const groupId = (event.source as webhook.GroupSource).groupId;
          if (!isGroupAllowed(groupId)) {
            console.warn(`⛔ [Group Whitelist] 忽略來自未授權群組 ${groupId} 的文字訊息: "${text}"`);
            continue;
          }

          // 管理員「當日訂單」查詢指令（幹部群組皆可用；或由 ADMIN_USER_IDS / 未獨立設幹部群時的預設群組使用）
          if (
            ['當日訂單', '今日訂單', '當天訂單', '今天訂單', '查當日訂單', '查看當日訂單'].includes(text.trim()) &&
            canRunAdminCommandInGroup(groupId, senderUserId)
          ) {
            const todayOrders = await getTodayOrders();
            await lineClient.replyMessage({
              replyToken,
              messages: [createTodayOrdersFlexMessage(todayOrders)],
            });
            continue;
          }

          // 幹部群組專屬控制指令處理 (接管、恢復、查狀態、即時日報)
          if (isAdminGroup(groupId)) {
            // 即時日報查詢
            if (['日報', '今日日報', '今日戰報', '營運日報'].includes(text.trim())) {
              const stats = await aggregateDailyStats();
              await lineClient.replyMessage({
                replyToken,
                messages: [createDailyReportFlexMessage(stats)],
              });
              continue;
            }

            // 幹部模式切換與狀態查詢
            let senderName = '幹部';
            if (senderUserId) {
              try {
                const profile = await lineClient.getGroupMemberProfile(groupId, senderUserId);
                senderName = profile.displayName;
              } catch {
                // 忽略個人名稱解析失敗
              }
            }
            const adminReply = await handleAdminGroupCommand(text, senderName);
            if (adminReply) {
              await lineClient.replyMessage({
                replyToken,
                messages: [adminReply],
              });
              continue;
            }
          }
        }

        // 1. 群組或個人中輸入「填資料」或「登記」➔ 彈出 Flex Message
        if (text === '填資料' || text === '登記' || text === '司機登記') {
          await lineClient.replyMessage({
            replyToken,
            messages: [
              createDriverRegisterFlexMessage(registerUrl),
            ],
          });
          continue;
        }

        // 2. 使用者直接輸入「修改資料」文字指令
        if (text === '修改資料') {
          if (!senderUserId) {
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '⚠️ 無法取得您的 LINE User ID，請先加官方帳號為好友或直接開啟登記頁面。' }],
            });
            continue;
          }

          const driver = await getDriverById(senderUserId);
          if (!driver || !driver.registered) {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `⚠️ 系統查無您的司機登記紀錄。\n\n請您先點擊下方連結完成初次登記：\n${registerUrl}`,
                },
              ],
            });
          } else {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `📋 您目前登記的車卡資料如下：\n\n👤 駕駛姓名：${driver.display_name || '未填'}\n🔢 車牌號碼：${driver.plate_number || '未填'}\n🎨 車輛顏色：${driver.car_color || '未填'}\n🚙 車輛廠牌：${driver.car_brand || '未填'}\n📞 聯絡電話：${driver.phone || '未填'}\n📝 車內注意事項：${driver.notes || '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000'}\n\n若需修改，請點擊下方專屬頁面直接更新：\n${registerUrl}`,
                },
              ],
            });
          }
          continue;
        }

        // 3. 嘗試比對是否符合「司機車輛資料登記範本 (文字直填)」
        const parsedDriver = parseDriverRegistrationText(text);
        if (parsedDriver && senderUserId) {
          console.log(`🚗 [司機文字登記成功] 司機 ${senderUserId} 登記資料:`, parsedDriver);

          const saved = await upsertDriver({
            line_user_id: senderUserId,
            display_name: parsedDriver.displayName,
            plate_number: parsedDriver.plateNumber,
            car_color: parsedDriver.carColor,
            car_brand: parsedDriver.carBrand,
            phone: parsedDriver.phone,
            notes: parsedDriver.notes,
            registered: true,
            status: 'active',
          });

          // 若有設定司機專屬 Rich Menu，自動為新司機綁定
          linkDriverRichMenu(senderUserId).catch((rmErr) => {
            console.warn('[Line Webhook] 司機 Rich Menu 自動綁定失敗:', rmErr.message);
          });

          await lineClient.replyMessage({
            replyToken,
            messages: [
              {
                type: 'text',
                text: `✅【${saved.display_name || '夥伴'}】你的司機車卡資料已經建立完成！\n\n🚙 車型：${saved.car_brand || '未填'}\n🔢 車號：${saved.plate_number || '未填'}\n🎨 車色：${saved.car_color || '未填'}\n📝 注意事項：${saved.notes || '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000'}\n\n已為您正式開通派單接單權限！若日後需變更資料，隨時輸入「修改資料」即可調整。`,
              },
            ],
          });
          continue;
        }

        // 4. 司機回報「到」/「到達」：車輛抵達上車地點，通知乘客
        if (text === '到' || text === '我到了' || text === '已抵達' || text === '到達') {
          if (!senderUserId) continue;

          // 需求：司機回報全面改在 1:1 OA 進行，群組內發送則提醒前往 1:1 OA
          if (event.source.type === 'group' || event.source.type === 'room') {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `⚠️ 為維護群組秩序，行程進度回報（到達、客上、乘客下車）請至「1:1 官方帳號」進行！\n👉 請點擊前往 1:1 OA：${env.OFFICIAL_ACCOUNT_URL || 'https://line.me/R/ti/p/@688muuaw'}`,
                },
              ],
            });
            continue;
          }

          const activeOrder = await getActiveOrderByDriverId(senderUserId);

          if (!activeOrder) {
            console.log(`[Driver Arrival] 司機 ${senderUserId} 回報「到」，但無進行中之訂單`);
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '⚠️ 查無您目前進行中的接單行程。' }],
            });
            continue;
          }

          console.log(`[Driver Arrival] 司機 ${senderUserId} 已到達訂單 ${activeOrder.id} 上車地！通知乘客: ${activeOrder.customer_id}`);

          // 持久化記錄司機已到點狀態
          await markDriverArrived(activeOrder.id);

          // 透過 1:1 OA 通知乘客，附帶 Quick Reply 按鈕 (「準時」、「晚1-5分鐘」、「📞 電話聯繫」)
          if (activeOrder.customer_id) {
            try {
              const driver = await getDriverById(senderUserId);
              const driverPhone = driver?.phone?.replace(/[^0-9]/g, '');

              const quickReplyItems: messagingApi.QuickReplyItem[] = [
                {
                  type: 'action',
                  action: {
                    type: 'message',
                    label: '✅ 準時',
                    text: '準時，我正在前往上車點！',
                  },
                },
                {
                  type: 'action',
                  action: {
                    type: 'message',
                    label: '⏳ 晚1-5分鐘',
                    text: '稍微耽擱，約晚 1-5 分鐘抵達，請稍候！',
                  },
                },
              ];

              // 若司機有登記聯絡電話，掛載「📞 電話聯繫」按鈕
              if (driverPhone) {
                quickReplyItems.push({
                  type: 'action',
                  action: {
                    type: 'uri',
                    label: '📞 電話聯繫',
                    uri: `tel:${driverPhone}`,
                  },
                });
              }

              await lineClient.pushMessage({
                to: activeOrder.customer_id,
                messages: [
                  {
                    type: 'text',
                    text: '🚖 司機已抵達指定上車地，請確認車號車色後上車！\n\n⏳ 溫馨提醒：司機等待時間為您選擇的時間加上 5 分鐘緩衝（例如選「準時」，司機可等候 5 分鐘）。超過緩衝 5 分鐘後，將按每分鐘計費。',
                    quickReply: {
                      items: quickReplyItems,
                    },
                  },
                ],
              });
              console.log(`[Driver Arrival] ✅ 成功透過 1:1 OA 通知乘客已抵達 (包含電話聯繫按鈕: ${Boolean(driverPhone)}): ${activeOrder.customer_id}`);
            } catch (notifyErr: any) {
              console.error('[Driver Arrival] 通知乘客失敗:', notifyErr.message);
            }
          }

          // 1:1 回覆司機確認訊息，下方附帶 Quick Reply 按鈕：「拍現場照給乘客」「從相簿傳照片」「客上」「客人未出現」
          await lineClient.replyMessage({
            replyToken,
            messages: [
              {
                type: 'text',
                text: '✅ 已收到到點回報！系統已透過 1:1 OA 通知乘客「司機已抵達」。\n📸 您也可以直接按下方按鈕拍一張現場照片傳給乘客，方便更快會合喔！',
                quickReply: {
                  items: [
                    {
                      type: 'action',
                      action: {
                        type: 'camera',
                        label: '📸 拍現場照給乘客',
                      },
                    },
                    {
                      type: 'action',
                      action: {
                        type: 'cameraRoll',
                        label: '🖼️ 從相簿傳照片',
                      },
                    },
                    {
                      type: 'action',
                      action: {
                        type: 'message',
                        label: '🚕 客上',
                        text: '客上',
                      },
                    },
                    {
                      type: 'action',
                      action: {
                        type: 'message',
                        label: '🚫 客人未出現',
                        text: '客人未出現',
                      },
                    },
                  ],
                },
              },
            ],
          });
          continue;
        }

        // 4.5 司機回報「客人未出現」：取消訂單並為司機後台計點 +1 點補單點數
        if (
          text === '客人未出現' ||
          text === '未出現' ||
          text === '乘客未出現' ||
          text === '客人沒出現' ||
          text === '空趟'
        ) {
          if (!senderUserId) continue;

          if (event.source.type === 'group' || event.source.type === 'room') {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `⚠️ 為維護群組秩序，行程進度回報（到達、客上、客人未出現、乘客下車）請至「1:1 官方帳號」進行！\n👉 請點擊前往 1:1 OA：${env.OFFICIAL_ACCOUNT_URL || 'https://line.me/R/ti/p/@688muuaw'}`,
                },
              ],
            });
            continue;
          }

          const activeOrder = await getActiveOrderByDriverId(senderUserId);
          if (!activeOrder) {
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '⚠️ 查無您目前進行中的接單行程。' }],
            });
            continue;
          }

          await updateOrderStatus(activeOrder.id, 'cancelled');
          if (activeOrder.customer_id && getCustomerChatOrderId(activeOrder.customer_id) === activeOrder.id) {
            endCustomerChatSession(activeOrder.customer_id);
          }

          // 後台計點：為司機增加 1 點補單點數
          const newPoints = await addDriverCompensationPoint(senderUserId, 1);

          // 通知乘客訂單已因未出現而取消
          if (activeOrder.customer_id) {
            try {
              await lineClient.pushMessage({
                to: activeOrder.customer_id,
                messages: [
                  {
                    type: 'text',
                    text: `⚠️ 司機已於指定上車地（${activeOrder.pickup_address}）等候，因未見您出現，本趟叫車訂單（#${activeOrder.id.slice(-4)}）已取消。如需再次用車，請重新預約叫車。`,
                  },
                ],
              });
            } catch (custErr: any) {
              console.warn('[Passenger No-Show] 推播乘客失敗:', custErr.message);
            }
          }

          // 回覆司機確認並告知已獲得補單點數
          await lineClient.replyMessage({
            replyToken,
            messages: [
              {
                type: 'text',
                text: `✅ 已收到「客人未出現」回報，本筆訂單（#${activeOrder.id.slice(-4)}）已取消結案。\n\n🎁 系統已自動為您補償 +1 點【補單點數】（目前可用：${newPoints} 點）！\n下次於接單頁面勾選「使用補單點數」，喊單當下即可立即結單中單，不用再等 30 秒規則！🚖`,
              },
            ],
          });
          continue;
        }

        // 5. 司機回報「客上」：乘客上車，更新狀態為 picked_up 並推播溫馨叮嚀
        if (text === '客上' || text === '客人上車' || text === '已上車') {
          if (!senderUserId) continue;

          // 需求：司機回報全面改在 1:1 OA 進行，群組內發送則提醒前往 1:1 OA
          if (event.source.type === 'group' || event.source.type === 'room') {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `⚠️ 為維護群組秩序，行程進度回報（到達、客上、乘客下車）請至「1:1 官方帳號」進行！\n👉 請點擊前往 1:1 OA：${env.OFFICIAL_ACCOUNT_URL || 'https://line.me/R/ti/p/@688muuaw'}`,
                },
              ],
            });
            continue;
          }

          const activeOrder = await getActiveOrderByDriverId(senderUserId);

          if (!activeOrder) {
            console.log(`[Passenger Boarded] 司機 ${senderUserId} 回報「客上」，但無進行中之訂單`);
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '⚠️ 查無您目前進行中的接單行程。' }],
            });
            continue;
          }

          console.log(`[Passenger Boarded] 司機 ${senderUserId} 回報客上！訂單: ${activeOrder.id}, 乘客: ${activeOrder.customer_id}`);

          // 更新訂單狀態為 picked_up
          await updateOrderStatus(activeOrder.id, 'picked_up');

          // 1:1 OA 傳給客人完整文案
          if (activeOrder.customer_id) {
            try {
              const passengerMessage =
                `司機已回報 您上車囉
感謝搭乘 歡迎您再次預約
溫馨提醒
下車請記得隨身物品
為了您個資的安全
如有司機向您留聯絡方式
下車後請馬上告知小編
若乘車體驗不錯 歡迎分享給朋友
${env.OFFICIAL_ACCOUNT_URL || 'https://line.me/R/ti/p/@688muuaw'}`;

              await lineClient.pushMessage({
                to: activeOrder.customer_id,
                messages: [
                  {
                    type: 'text',
                    text: passengerMessage,
                  },
                ],
              });
              console.log(`[Passenger Boarded] ✅ 成功透過 1:1 OA 推播客上溫馨提醒至乘客: ${activeOrder.customer_id}`);
            } catch (custErr: any) {
              console.error('[Passenger Boarded] 推播乘客失敗:', custErr.message);
            }
          }

          // 1:1 回覆司機確認訊息，並顯示該張訂單與金額的 Flex Message（含「確認金額並回報」與「調整訂單金額並回報」按鈕）
          const defaultFare = getOrderDefaultFare(activeOrder);
          const driverProfile = await getDriverById(senderUserId);
          const boardedFareFlex = createDriverBoardedFareConfirmFlexMessage({
            orderId: activeOrder.id,
            driverName: driverProfile?.display_name || '司機夥伴',
            pickupAddress: activeOrder.pickup_address,
            dropoffAddress: activeOrder.dropoff_address,
            passengerCount: activeOrder.passenger_count || 1,
            fare: defaultFare,
          });

          await lineClient.replyMessage({
            replyToken,
            messages: [
              {
                type: 'text',
                text:
                  defaultFare !== null
                    ? '👍 已收到「客上」回報！系統已發送感謝搭乘與安全叮嚀給乘客。\n\n以下為本筆訂單與金額資訊，請於行程結束時點選「確認金額並回報」或「調整訂單金額並回報」完成結單：'
                    : '👍 已收到「客上」回報！系統已發送感謝搭乘與安全叮嚀給乘客。\n\n因本單乘客未提供詳細下車地址，請於抵達下車時點選下方「填寫訂單金額並回報」（金額為必填）完成結單：',
              },
              boardedFareFlex,
            ],
          });
          continue;
        }

        // 5.5 司機回報「乘客下車 / 確認金額並回報」：抵達目的地，正式結單並回報至群組
        if (
          text === '乘客下車' ||
          text === '下車' ||
          text === '已下車' ||
          text === '結單' ||
          text === '下客' ||
          text === '確認金額並回報'
        ) {
          if (!senderUserId) continue;

          // 需求：司機回報全面改在 1:1 OA 進行，群組內發送則提醒前往 1:1 OA
          if (event.source.type === 'group' || event.source.type === 'room') {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `⚠️ 為維護群組秩序，行程進度回報（到達、客上、乘客下車）請至「1:1 官方帳號」進行！\n👉 請點擊前往 1:1 OA：${env.OFFICIAL_ACCOUNT_URL || 'https://line.me/R/ti/p/@688muuaw'}`,
                },
              ],
            });
            continue;
          }

          const activeOrder = await getActiveOrderByDriverId(senderUserId);

          if (!activeOrder) {
            console.log(`[Trip Completed] 司機 ${senderUserId} 回報「乘客下車」，但無進行中之訂單`);
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '⚠️ 查無您目前進行中的接單行程。' }],
            });
            continue;
          }

          console.log(`[Trip Completed] 司機 ${senderUserId} 回報行程結束結單！訂單: ${activeOrder.id}, 乘客: ${activeOrder.customer_id}`);

          const finalFare = getOrderDefaultFare(activeOrder);
          if (finalFare === null || finalFare <= 0) {
            const requiredFareCard = createDriverBoardedFareConfirmFlexMessage({
              orderId: activeOrder.id,
              pickupAddress: activeOrder.pickup_address,
              dropoffAddress: activeOrder.dropoff_address,
              passengerCount: activeOrder.passenger_count || 1,
              fare: null,
            });
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: '⚠️ 此筆訂單乘客未提供詳細下車地址，回報下車時「填寫金額」這一欄為必填！請點擊下方按鈕填寫實際車資金額並完成結單回報：',
                },
                requiredFareCard,
              ],
            });
            continue;
          }

          // 更新訂單狀態為 done (正式結單) 並儲存金額
          const completedOrder = (await completeOrderWithFare(activeOrder.id, finalFare)) || activeOrder;
          if (activeOrder.customer_id && getCustomerChatOrderId(activeOrder.customer_id) === activeOrder.id) {
            endCustomerChatSession(activeOrder.customer_id);
          }

          const driverProfile = await getDriverById(senderUserId);
          const driverName = driverProfile?.display_name || '司機夥伴';

          // 偵測上車地點與下車地點距離，若小於 5 公里即算短程單
          const shortTripEval = await evaluateShortTripOnCompletion({
            order: completedOrder,
          });

          // 1. 傳送到司機群組 (chatroom)：這筆訂單已完結，金額要顯示
          const targetGroupId = env.DRIVER_GROUP_ID || 'C5179346ac8b2f3312cabe051ca818355';
          if (targetGroupId) {
            try {
              const groupCompletedFlex = createGroupOrderCompletedFlexMessage({
                orderId: activeOrder.id,
                driverName,
                pickupAddress: activeOrder.pickup_address,
                dropoffAddress: activeOrder.dropoff_address,
                fare: finalFare,
                isAdjusted: false,
              });
              await lineClient.pushMessage({
                to: targetGroupId,
                messages: [groupCompletedFlex],
              });
              console.log(`[Trip Completed] ✅ 成功向司機群組推播訂單 #${activeOrder.id.slice(-4)} 完結與金額 $${finalFare}`);
            } catch (gErr: any) {
              console.warn('[Trip Completed] 推播司機群組結單失敗:', gErr.message);
            }
          }

          // 2. 1:1 回覆司機結單確認（依需求，結單金額回報無須推播客人的 1:1 OA；若為短程單，附上短程單提示 Flex Message 並發送管理群組核實 Flex Message）
          const replyMessages: messagingApi.Message[] = [
            {
              type: 'text',
              text: `🎉【本次行程已圓滿結單】\n\n🟢 上車：${activeOrder.pickup_address}\n🔴 下車：${activeOrder.dropoff_address || '乘客指定地點'}\n💰 本趟車資：$${finalFare}\n\n已同步將訂單完結與金額回報至聊天室群組！辛苦司機夥伴了！祝您行車平安、接單順利！🚖`,
            },
          ];

          if (shortTripEval.isShortTrip && shortTripEval.dropoffAddress && shortTripEval.distanceKm !== null) {
            const { driverFlex } = await notifyShortTripForVerification({
              order: completedOrder,
              driverId: senderUserId,
              driverName,
              dropoffAddress: shortTripEval.dropoffAddress,
              distanceKm: shortTripEval.distanceKm,
              fare: finalFare,
              pushToDriver: false,
            });
            replyMessages.push(driverFlex);
          }

          await lineClient.replyMessage({
            replyToken,
            messages: replyMessages,
          });
          continue;
        }

        // 5.55 司機輸入「我知道了」確認預約單
        if (text === '我知道了' || text === '收到預約' || text === '確認預約') {
          if (!senderUserId) continue;
          const scheduledOrders = await getScheduledOrdersByDriverId(senderUserId);
          const targetOrder =
            scheduledOrders.find((o) => !hasDriverAck(o)) || scheduledOrders[0];

          if (!targetOrder) {
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '⚠️ 目前查無您需要確認的預約單行程。' }],
            });
            continue;
          }

          const ackRes = await acknowledgeReservationOrder(targetOrder.id, senderUserId);
          if (ackRes.success && ackRes.order) {
            const scheduledText = extractScheduledTimeText(ackRes.order);
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `✅【已收到「我知道了」確認】\n您已確認承接預約訂單 #${targetOrder.id.slice(-4)}（預約時間：${scheduledText}）。\n系統將於預約單前 1 小時，在您的 1:1 官方帳號通知您前往上車地點載客（並附完整訂單資訊 Flex Message）！🚖`,
                },
              ],
            });
            checkAndSendReservationReminders().catch(() => { });
          }
          continue;
        }

        // 5.6 司機查詢「目前行程」
        if (text === '目前行程' || text === '當前行程') {
          if (!senderUserId) continue;
          if (event.source.type === 'user') {
            const activeOrder = await getActiveOrderByDriverId(senderUserId);
            if (!activeOrder) {
              await lineClient.replyMessage({
                replyToken,
                messages: [{ type: 'text', text: '🚕 目前沒有進行中的接單行程。' }],
              });
              continue;
            }

            const driver = await getDriverById(senderUserId);
            const orderCard = createDriverOrderCardFlexMessage({
              driverName: driver?.display_name || '司機夥伴',
              orderId: activeOrder.id,
              pickupAddress: activeOrder.pickup_address,
              dropoffAddress: activeOrder.dropoff_address,
              passengerCount: activeOrder.passenger_count || 1,
              etaMinutes: 5,
              scheduledTimeText: activeOrder.note?.replace('預約時間: ', ''),
            });

            await lineClient.replyMessage({
              replyToken,
              messages: [
                { type: 'text', text: `📋 這是您目前進行中的行程任務：` },
                orderCard,
              ],
            });
            continue;
          }
        }

        // 6. 個人 1:1 聊天室指令與叫車處理
        if (event.source.type === 'user') {
          const userSource = event.source as webhook.UserSource;

          // 自動依資料庫身分同步 Rich Menu（司機工作台 vs 乘客選單）
          if (userSource.userId) {
            syncUserRichMenuByRole(userSource.userId).catch(() => { });
          }

          // A. 檢查是否命中「靜默問題/特殊關鍵字」（客訴、退費、遺失物、找客服等）
          const silentCheck = checkSilentQuestion(text);
          if (silentCheck.isSilent) {
            console.log(`🔇 [Silent Question] 乘客訊息命中靜默問題: "${silentCheck.matchedKeyword}" (${silentCheck.category})，保持靜默不回覆。`);

            // 若規則設定需通報，推播提醒至幹部群組
            if (silentCheck.notifyAdmin && env.ADMIN_GROUP_ID) {
              let passengerName = '乘客';
              const pUserId = userSource.userId || 'unknown';
              if (userSource.userId) {
                try {
                  const profile = await lineClient.getProfile(userSource.userId);
                  passengerName = profile.displayName;
                } catch {
                  // 忽略個人名稱解析失敗
                }
              }
              const alertFlex = createSilentAlertForAdmin({
                passengerName,
                passengerUserId: pUserId,
                messageText: text,
                matchedKeyword: silentCheck.matchedKeyword || '特殊問題',
                category: silentCheck.category,
              });
              try {
                await lineClient.pushMessage({
                  to: env.ADMIN_GROUP_ID,
                  messages: [alertFlex],
                });
              } catch (alertErr: any) {
                console.warn('[Silent Question] 推播幹部群組失敗:', alertErr.message);
              }
            }
            continue; // 保持靜默，不進行任何機器人自動回覆
          }

          // B. 檢查是否處於「幹部人工接管模式」
          if (await isManualTakeoverActive()) {
            console.log(`🛑 [Manual Takeover] 系統目前由幹部手動接管中，略過機器人自動回覆與派單: "${text}"`);
            continue; // 不由機器人回覆，由真人客服直接透過 LINE OA 後台回覆
          }

          // 先取得乘客目前活躍訂單狀態，讓後續取消、重貼防呆、催單與問答皆具備「狀態感知」
          const customerIdForState = userSource.userId;
          const customerActiveOrders = customerIdForState
            ? await getActiveOrdersByCustomerId(customerIdForState)
            : [];
          const waitingOrders = customerActiveOrders.filter(
            (o) => o.status === 'pending' || o.status === 'dispatching'
          );
          const assignedOrders = customerActiveOrders.filter(
            (o) =>
              Boolean(o.driver_id) &&
              ['accepted', 'in_progress', 'arrived', 'picked_up'].includes(o.status)
          );
          const hasActiveOrder = customerActiveOrders.length > 0;
          const hasWaitingOrder = waitingOrders.length > 0;

          // 輔助：通知幹部群組需要真人客服介入
          const notifyAdminForHumanHandoff = async (matchedKeyword: string, category: string) => {
            if (!env.ADMIN_GROUP_ID) return;
            let passengerName = '乘客';
            const pUserId = userSource.userId || 'unknown';
            if (userSource.userId) {
              try {
                const profile = await lineClient.getProfile(userSource.userId);
                passengerName = profile.displayName;
              } catch {
                // ignore
              }
            }
            const alertFlex = createSilentAlertForAdmin({
              passengerName,
              passengerUserId: pUserId,
              messageText: text,
              matchedKeyword,
              category,
            });
            try {
              await lineClient.pushMessage({
                to: env.ADMIN_GROUP_ID,
                messages: [alertFlex],
              });
            } catch (alertErr: any) {
              console.warn('[Human Handoff] 推播幹部群組失敗:', alertErr.message);
            }
          };

          // 預先解析是否為叫車表單 / 取消 / 跨區 / 禮貌確認
          const preParsedOrder = parseCustomerOrderMessage(text);
          const isExplicitOrderForm =
            preParsedOrder.isOrderTemplate ||
            ((text.includes('上車') || text.includes('1.')) &&
              (text.includes('下車') || text.includes('目的') || text.includes('2.'))) ||
            text.includes('乘車預約單');
          const cancelIntent = classifyCancelIntent(text, { hasActiveOrder, hasWaitingOrder });

          // C0. 若客人正處於「大地標上車點細部追問」草稿階段，優先吸收文字補充或取消草稿
          const pendingClarification = customerIdForState
            ? getPendingClarification(customerIdForState)
            : null;
          if (pendingClarification && !isExplicitOrderForm) {
            if (cancelIntent === 'explicit_cancel' || cancelIntent === 'implicit_cancel') {
              clearPendingClarification(customerIdForState!);
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: '✅ 已取消本次叫車，之後需要用車隨時傳送上車地點即可喔！🚕',
                  },
                ],
              });
              continue;
            }

            if (text.length >= 1 && text.length <= 80) {
              clearPendingClarification(customerIdForState!);
              const mergedPickup = mergePickupWithClarification(
                pendingClarification.parsedOrder.pickupAddress,
                text
              );
              await dispatchCustomerOrderFromParsed({
                lineClient,
                replyToken,
                customerId: customerIdForState,
                parsedOrder: pendingClarification.parsedOrder,
                overridePickupAddress: mergedPickup,
              });
              continue;
            }
          }

          // C. 若客人剛被告知「超出服務範圍」，且 15 分鐘內還在追問 ➔ 保持靜默並轉真人（通報幹部群組）
          const recentOutOfArea = customerIdForState
            ? getRecentOutOfAreaReply(customerIdForState)
            : null;
          if (recentOutOfArea) {
            if (isPoliteAckMessage(text)) {
              clearOutOfAreaReply(customerIdForState!);
              console.log(`🔇 [Out-of-Area Ack] 乘客回覆簡短確認「${text}」，清除跨區追蹤並保持靜默。`);
              continue;
            }
            const isNormalMenuOrAction =
              isExplicitOrderForm ||
              cancelIntent !== 'none' ||
              ['叫車', '預約叫車', '服務項目', '我要叫車', '開始叫車', '選單', '服務選單', '我的預約', '查詢預約'].includes(text);
            if (!isNormalMenuOrAction) {
              console.log(`🔇 [Out-of-Area Follow-up] 乘客針對超出範圍 (${recentOutOfArea.region}) 持續發問：「${text}」，轉真人客服並保持靜默。`);
              await notifyAdminForHumanHandoff(`超出服務範圍持續詢問 (${recentOutOfArea.region})`, '跨區轉真人');
              continue;
            }
            clearOutOfAreaReply(customerIdForState!);
          }

          // D. 首次詢問超出服務範圍地區（基隆、雙北、桃園含機場、新竹以外）➔ 先清楚回覆服務範圍
          const outOfAreaCheck = !isExplicitOrderForm ? detectOutOfAreaInquiry(text) : { isOutOfArea: false };
          if (outOfAreaCheck.isOutOfArea && outOfAreaCheck.region) {
            if (customerIdForState) {
              recordOutOfAreaReply(customerIdForState, outOfAreaCheck.region);
            }
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `您好！我們目前主要服務範圍為：\n📍 ${SERVICE_AREA_LABEL}\n\n【${outOfAreaCheck.region}】目前超出一般叫車範圍，暫無常駐合作車輛，不好意思！\n若您有跨縣市包車或特殊預約需求，歡迎直接留言說明，將由專人為您協助評估。🙏`,
                },
              ],
            });
            continue;
          }

          if (text.toLowerCase() === 'ping') {
            await lineClient.replyMessage({
              replyToken,
              messages: [{ type: 'text', text: '🏓 pong! 叫車系統正常運行中。' }],
            });
          } else if (text === '查id' || text.toLowerCase() === 'id') {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `👤 您的 LINE User ID:\n${userSource.userId}`,
                },
              ],
            });
          } else if (
            text.includes('準時') ||
            text.includes('晚1-5分鐘') ||
            text.includes('晚 1-5 分鐘') ||
            text.includes('正在前往上車點') ||
            text.includes('稍微耽擱')
          ) {
            // ==========================================
            // 需求 1: 乘客按下到點 Quick Reply 按鈕後的簡易回覆 (不觸發預設選單)
            // ==========================================
            console.log(`[Passenger Reply] 乘客 ${userSource.userId} 回覆: "${text}"`);

            // 1. 1:1 OA 立即回覆乘客：「好的，已幫您通知司機，請小心慢行！」
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: '好的，已幫您通知司機，請小心慢行！🚖',
                },
              ],
            });

            // 2. 同步將乘客的動態以 Flex Message 轉發至接單司機的 1:1 OA（附前往乘客目的地 Google Maps 導航按鈕，不發到群組）
            try {
              const activeOrder = userSource.userId ? await getActiveOrderByCustomerId(userSource.userId) : null;
              if (activeOrder?.driver_id) {
                const replyBrief = text.includes('準時') ? '【準時前來】正在前往上車點！' : '【稍候片刻】約晚 1-5 分鐘抵達！';
                const passengerReplyFlex = createPassengerArrivalReplyFlexMessage({
                  orderId: activeOrder.id,
                  replyText: replyBrief,
                  pickupAddress: activeOrder.pickup_address,
                  dropoffAddress: activeOrder.dropoff_address,
                  passengerCount: activeOrder.passenger_count,
                });
                passengerReplyFlex.quickReply = {
                  items: [
                    {
                      type: 'action',
                      action: {
                        type: 'message',
                        label: '🚕 客上 (乘客已上車)',
                        text: '客上',
                      },
                    },
                    {
                      type: 'action',
                      action: {
                        type: 'message',
                        label: '🚫 客人未出現',
                        text: '客人未出現',
                      },
                    },
                  ],
                };

                await lineClient.pushMessage({
                  to: activeOrder.driver_id,
                  messages: [passengerReplyFlex],
                });
                console.log(`[Passenger Reply] ✅ 已將乘客回覆以 Flex Message 轉發至司機 1:1 OA (${activeOrder.driver_id})`);
              } else {
                console.log('[Passenger Reply] 未找到接單司機或訂單已結束，無需轉發');
              }
            } catch (fwdErr: any) {
              console.warn('[Passenger Reply] 轉發司機 1:1 OA 失敗:', fwdErr.message);
            }
            continue;
          } else if (cancelIntent === 'explicit_cancel') {
            const customerId = userSource.userId;
            if (!customerId) continue;

            const activeOrders = customerActiveOrders;

            if (activeOrders.length === 0) {
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: '⚠️ 您目前沒有進行中的叫車訂單喔！\n若有搭車需求，請隨時輸入「上車地點」與「下車地點」，我們將立即為您派單。😊',
                  },
                ],
              });
              continue;
            }

            // 檢查文字中是否已包含指定單號後碼 (例如 #1234)
            const idMatch = text.match(/#([a-zA-Z0-9_-]+)/);

            // 需求 7: 若同時有兩單以上且使用者只輸入「取消」或「取消訂單」，以 Quick Reply 詢問指的是哪一單
            if (activeOrders.length > 1 && !idMatch) {
              const quickReplyItems: messagingApi.QuickReplyItem[] = activeOrders.map((o) => {
                const isRes = isFutureReservation(o);
                const typeLabel = isRes ? '📅 預約單' : '⚡ 即時單';
                const shortId = o.id.slice(-4);
                return {
                  type: 'action',
                  action: {
                    type: 'message',
                    label: `❌ 取消${typeLabel} #${shortId}`,
                    text: `取消訂單 #${shortId}`,
                  },
                };
              });

              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `📋 您目前有 ${activeOrders.length} 筆進行中的行程，請問您想要取消哪一筆呢？`,
                    quickReply: { items: quickReplyItems },
                  },
                ],
              });
              continue;
            }

            // 解析目標訂單
            let activeOrder: Order | undefined;
            if (idMatch) {
              const code = idMatch[1].toLowerCase();
              activeOrder = activeOrders.find(
                (o) => o.id.toLowerCase().endsWith(code) || o.id.toLowerCase() === code
              );
            }
            if (!activeOrder && activeOrders.length === 1) {
              activeOrder = activeOrders[0];
            }
            if (!activeOrder) {
              activeOrder = (await getActiveOrderByCustomerId(customerId)) || undefined;
            }

            if (!activeOrder) {
              await lineClient.replyMessage({
                replyToken,
                messages: [{ type: 'text', text: '⚠️ 查無此筆訂單或該訂單已結束。' }],
              });
              continue;
            }

            // 若乘客已經在車上 (客上狀態)，不允許線上直接取消，提醒告知司機安全靠邊
            if (activeOrder.status === 'picked_up') {
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: '⚠️ 您目前已在行程中（客上狀態），無法直接在線上取消。\n若需要提前結束行程或更改目的地，請直接向司機告知，司機將為您於合適地點安全停靠並結單！🚕',
                  },
                ],
              });
              continue;
            }

            // 若尚在 30 秒派單媒合中 (尚未有司機接單)，直接秒速取消
            if (activeOrder.status === 'pending' || activeOrder.status === 'dispatching') {
              await dispatchEngine.cancelDispatch(activeOrder.id);
              await updateOrderStatus(activeOrder.id, 'cancelled');
              clearOrderUrge(activeOrder.id);
              if (getCustomerChatOrderId(customerId) === activeOrder.id) {
                endCustomerChatSession(customerId);
              }

              // 1. 回覆乘客確認訊息
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `✅【叫車已取消】\n您的叫車需求（訂單 #${activeOrder.id.slice(-4)}）已成功取消。\n如需再次用車，歡迎隨時呼叫！✨`,
                  },
                ],
              });
              console.log(`[Cancel Order] 乘客 ${customerId} 成功取消媒合中訂單: ${activeOrder.id}`);

              // 2. 在司機聊天室 / 群組 (chatroom) 也推播該訂單已取消的訊息
              const targetGroupId = env.DRIVER_GROUP_ID || 'C5179346ac8b2f3312cabe051ca818355';
              if (targetGroupId) {
                try {
                  const cancelFlex = createGroupOrderCancelledFlexMessage({
                    orderId: activeOrder.id,
                    pickupAddress: activeOrder.pickup_address,
                    dropoffAddress: activeOrder.dropoff_address || undefined,
                  });
                  await lineClient.pushMessage({
                    to: targetGroupId,
                    messages: [cancelFlex],
                  });
                  console.log(`[Cancel Order] ✅ 成功向司機群組聊天室 ${targetGroupId} 推播訂單取消卡片！`);
                } catch (pushErr: any) {
                  console.error('[Cancel Order] ❌ 推播司機群組聊天室取消卡片失敗:', pushErr);
                }
              }

              continue;
            }

            // 若已有司機接單 (accepted 或 arrived)：
            // 提供二次確認 Quick Reply 防止誤按
            const isConfirmed = text.startsWith('確定取消');
            const shortId = activeOrder.id.slice(-4);
            const isRes = isFutureReservation(activeOrder);
            const typeLabel = isRes ? '📅 預約單' : '⚡ 即時單';

            if (!isConfirmed) {
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `⚠️ 提醒您：司機夥伴已接下您的${typeLabel}（#${shortId}）！\n📍 上車地點：${activeOrder.pickup_address}\n\n請問您確認要取消此筆訂單嗎？`,
                    quickReply: {
                      items: [
                        {
                          type: 'action',
                          action: {
                            type: 'message',
                            label: `🔴 確定取消 #${shortId}`,
                            text: `確定取消 #${shortId}`,
                          },
                        },
                        {
                          type: 'action',
                          action: {
                            type: 'message',
                            label: '🟢 繼續保留行程',
                            text: '繼續等待司機',
                          },
                        },
                      ],
                    },
                  },
                ],
              });
              continue;
            }

            // 乘客已確認取消司機已接單之訂單
            await updateOrderStatus(activeOrder.id, 'cancelled');
            clearOrderUrge(activeOrder.id);
            if (getCustomerChatOrderId(customerId) === activeOrder.id) {
              endCustomerChatSession(customerId);
            }

            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `✅【訂單已取消】\n已為您取消${typeLabel} #${shortId}。\n系統已同步通知接單司機停止前往，感謝您的體諒與配合！`,
                },
              ],
            });

            // 即時推播通知接單司機 1:1 OA，並為司機後台計點 +1 點補單點數
            if (activeOrder.driver_id) {
              const newPoints = await addDriverCompensationPoint(activeOrder.driver_id, 1);
              try {
                await lineClient.pushMessage({
                  to: activeOrder.driver_id,
                  messages: [
                    {
                      type: 'text',
                      text: `📢【訂單取消通知】\n乘客已取消${typeLabel} #${shortId}（上車點：${activeOrder.pickup_address}）。\n\n🎁 系統已自動為您補償 +1 點【補單點數】（目前可用：${newPoints} 點）！\n下次於接單頁面勾選「使用補單點數」，喊單當下即可立即結單中單，不用再等 30 秒規則！辛苦了！🚖`,
                    },
                  ],
                });
                console.log(`[Cancel Order] ✅ 成功推播訂單取消與補單點數通知至司機 1:1 OA: ${activeOrder.driver_id} (目前點數: ${newPoints})`);
              } catch (pushErr: any) {
                console.warn('[Cancel Order] 推播司機失敗:', pushErr.message);
              }
            }
            continue;
          } else if (cancelIntent === 'implicit_cancel' && hasActiveOrder) {
            // 隱含取消（如「算了」「已經搭到車了」「太久了不等了」）➔ 不武斷刪單，彈出確認按鈕
            const target = waitingOrders[0] || assignedOrders[0] || customerActiveOrders[0];
            const shortId = target.id.slice(-4);
            const isAssigned = Boolean(target.driver_id && ['accepted', 'arrived', 'in_progress'].includes(target.status));
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: isAssigned
                    ? `請問您是要【取消】目前已安排司機的行程（#${shortId}，上車點：${target.pickup_address}）嗎？`
                    : `請問您是要【取消】目前正在找車中的訂單（#${shortId}，上車點：${target.pickup_address}）嗎？`,
                  quickReply: {
                    items: [
                      {
                        type: 'action',
                        action: {
                          type: 'message',
                          label: `🔴 確定取消 #${shortId}`,
                          text: `確定取消 #${shortId}`,
                        },
                      },
                      {
                        type: 'action',
                        action: {
                          type: 'message',
                          label: '🟢 繼續等車',
                          text: '繼續等待司機',
                        },
                      },
                    ],
                  },
                },
              ],
            });
            continue;
          } else if (cancelIntent === 'ambiguous_number' && hasWaitingOrder) {
            // 尋車中只輸入單一數字（例如截圖 2 等很久後打「2」）➔ 詢問是取消還是補填人數
            const target = waitingOrders[0];
            const shortId = target.id.slice(-4);
            const numVal = text.trim();
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `請問您輸入的「${numVal}」是指要取消目前找車中的訂單（#${shortId}），還是補充乘車人數為 ${numVal} 位呢？`,
                  quickReply: {
                    items: [
                      {
                        type: 'action',
                        action: {
                          type: 'message',
                          label: `❌ 取消叫車 #${shortId}`,
                          text: `取消訂單 #${shortId}`,
                        },
                      },
                      {
                        type: 'action',
                        action: {
                          type: 'message',
                          label: `👥 補填 ${numVal} 人`,
                          text: `補填人數 ${numVal} #${shortId}`,
                        },
                      },
                      {
                        type: 'action',
                        action: {
                          type: 'message',
                          label: '⏳ 繼續找車',
                          text: '繼續等待司機',
                        },
                      },
                    ],
                  },
                },
              ],
            });
            continue;
          } else if (text.startsWith('補填人數')) {
            const match = text.match(/補填人數\s*(\d+)(?:\s*#([a-zA-Z0-9_-]+))?/);
            const count = match ? parseInt(match[1], 10) : 1;
            const code = match?.[2]?.toLowerCase();
            const target =
              (code && customerActiveOrders.find((o) => o.id.toLowerCase().endsWith(code))) ||
              waitingOrders[0] ||
              customerActiveOrders[0];
            if (target) {
              await updateOrderPassengerCount(target.id, count);
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `✅ 已為您將訂單 #${target.id.slice(-4)} 的乘車人數更新為 ${count} 位，系統正持續為您尋車中！🚖`,
                  },
                ],
              });
            } else {
              await lineClient.replyMessage({
                replyToken,
                messages: [{ type: 'text', text: '⚠️ 目前沒有進行中的訂單可供補填人數喔！' }],
              });
            }
            continue;
          } else if (isExplicitUrgeTrigger(text)) {
            // 催單加急行為：第 1 次發一則催單提醒到司機群組，第 2 次起只通知幹部群組由人工處理
            const targetOrder = waitingOrders[0];
            if (!targetOrder) {
              const assigned = assignedOrders[0];
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: assigned
                      ? `🚖 您的訂單（#${assigned.id.slice(-4)}）已有司機接單前往中，如需聯繫司機請直接輸入訊息即可轉達！`
                      : '⚠️ 您目前沒有正在尋車中的訂單喔！如需叫車請直接輸入上下車地點。',
                  },
                ],
              });
              continue;
            }

            const shortId = targetOrder.id.slice(-4);
            const waitMins = Math.max(
              1,
              Math.round((Date.now() - new Date(targetOrder.created_at).getTime()) / 60000)
            );
            const urgeResult = recordOrderUrge(targetOrder.id);

            if (urgeResult.action === 'notify_driver_group') {
              const targetGroupId = env.DRIVER_GROUP_ID || 'C5179346ac8b2f3312cabe051ca818355';
              const bidUrl = env.LIFF_ID
                ? `https://liff.line.me/${env.LIFF_ID}/driver/bid?orderId=${targetOrder.id}`
                : `${getAppBaseUrl()}/driver/bid?orderId=${targetOrder.id}`;
              if (targetGroupId) {
                try {
                  const noteMeta = extractOrderMetadataFromNote(targetOrder.note);
                  const urgentFlex = createGroupDispatchOrderFlexMessage({
                    orderId: targetOrder.id,
                    pickupAddress: targetOrder.pickup_address,
                    dropoffAddress: targetOrder.dropoff_address || undefined,
                    passengerCount: targetOrder.passenger_count || 1,
                    isReservation: false,
                    isUrgent: true,
                    serviceType: targetOrder.service_type,
                    note: noteMeta.cleanNote,
                    fixedRoute: extractFixedRoute(targetOrder),
                    bidUrl,
                  });
                  await lineClient.pushMessage({
                    to: targetGroupId,
                    messages: [urgentFlex],
                  });
                } catch (urgeErr: any) {
                  console.warn('[Urge Dispatch] 推播司機群組催單 Flex Message 失敗:', urgeErr.message);
                }
              }

              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `🔔 已為您向車隊司機發送【加急尋車提醒】（訂單 #${shortId}）！\n請稍候片刻，一有司機接單會第一時間通知您。🚖`,
                    quickReply: {
                      items: [
                        {
                          type: 'action',
                          action: {
                            type: 'message',
                            label: '🙋 仍未有車・通知專員協助',
                            text: '催單加急',
                          },
                        },
                        {
                          type: 'action',
                          action: {
                            type: 'message',
                            label: `❌ 取消叫車 #${shortId}`,
                            text: `取消訂單 #${shortId}`,
                          },
                        },
                      ],
                    },
                  },
                ],
              });
            } else {
              // 第 2 次（含以上）催單：不再洗版司機群組，改為只通知幹部群組由人工處理
              await notifyAdminForHumanHandoff(
                `乘客再次催單 #${shortId}（第 ${urgeResult.urgeNumber} 次，已等 ${waitMins} 分鐘）`,
                '催單人工調度'
              );
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `🙋 已通知車隊幹部專員為您人工加急調度（訂單 #${shortId}），請稍候專員協助！\n若較趕時間，也可隨時點選下方取消。`,
                    quickReply: {
                      items: [
                        {
                          type: 'action',
                          action: {
                            type: 'message',
                            label: `❌ 取消叫車 #${shortId}`,
                            text: `取消訂單 #${shortId}`,
                          },
                        },
                      ],
                    },
                  },
                ],
              });
            }
            continue;
          } else if (isSecondCarRequest(text)) {
            // 截圖 7：「有別台車到三重嗎」或點擊「另外再叫一台車」➔ 不誤轉現任司機，直接帶入填單格式
            if (customerIdForState) {
              markAllowSecondOrder(customerIdForState);
            }
            const blankRideFillIn = `1. 上車地點：\n2. 下車地點：\n3. 人數：\n4. 乘車時間：`;
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: '沒問題！您原本的行程不受影響，若需【另外加叫一台車】，請直接點選下方按鈕帶入格式填寫上下車地點，我們馬上另外為您派車！🚖',
                  quickReply: {
                    items: [
                      {
                        type: 'action',
                        action: {
                          type: 'postback',
                          label: '📝 填寫第二台車資訊',
                          data: 'action=service_select&service=city_ride',
                          displayText: '填寫第二台車叫車資訊',
                          inputOption: 'openKeyboard',
                          fillInText: blankRideFillIn,
                        },
                      },
                    ],
                  },
                },
              ],
            });
            continue;
          } else if (text === '繼續等待司機' || text.includes('繼續等待') || text.includes('保留行程')) {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: '好的！司機夥伴正在全力為您準備與前往上車地點，感謝您的耐心等候！🚖✨',
                },
              ],
            });
            continue;
          } else if (
            text.includes('與司機溝通') ||
            text.includes('聯絡司機') ||
            text.includes('聯繫司機') ||
            text === '溝通'
          ) {
            // ==========================================
            // 需求 5 & 7: 乘客開啟「與司機溝通」雙向傳訊功能
            // ==========================================
            const customerId = userSource.userId;
            if (!customerId) continue;

            const commResult = await resolveOrderForCommunication(customerId, text);

            if (commResult.noOrders) {
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: '⚠️ 您目前沒有進行中的叫車訂單喔！\n若有搭車需求，請隨時輸入上車地點與下車地點叫車。😊',
                  },
                ],
              });
              continue;
            }

            if (commResult.pendingOnly) {
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: '⏳ 您的訂單目前正在為您尋找司機中，待司機接單後即可透過 1:1 官方帳號與司機直接對話！',
                  },
                ],
              });
              continue;
            }

            if (commResult.needsDisambiguation) {
              // 需求 7: 多單時以 Quick Reply 詢問指哪一單
              const quickReplyItems: messagingApi.QuickReplyItem[] = commResult.ordersWithDriver.map((o) => {
                const isRes = isFutureReservation(o);
                const typeLabel = isRes ? '📅 預約' : '⚡ 即時';
                const shortId = o.id.slice(-4);
                return {
                  type: 'action',
                  action: {
                    type: 'message',
                    label: `💬 溝通${typeLabel} #${shortId}`,
                    text: `與司機溝通 #${shortId}`,
                  },
                };
              });

              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `💬 您目前有多筆已有司機接單的行程，請問您想與哪一位司機溝通呢？`,
                    quickReply: { items: quickReplyItems },
                  },
                ],
              });
              continue;
            }

            if (commResult.targetOrder) {
              const target = commResult.targetOrder;
              startCustomerChatSession(customerId, target.id);
              const isRes = isFutureReservation(target);
              const typeLabel = isRes ? '📅 預約單' : '⚡ 即時單';
              const shortId = target.id.slice(-4);

              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `💬【已開啟與司機溝通】\n已為您接通${typeLabel}（#${shortId}）之接單司機！\n📍 上車地點：${target.pickup_address}\n\n您接下來在此輸入的文字訊息，系統將會即時轉發給司機。\n（若需結束對話，請輸入「結束溝通」）`,
                    quickReply: {
                      items: [
                        {
                          type: 'action',
                          action: {
                            type: 'message',
                            label: '❌ 結束溝通',
                            text: '結束溝通',
                          },
                        },
                      ],
                    },
                  },
                ],
              });
              continue;
            }
          } else if (
            text === '我的預約' ||
            text === '查詢預約' ||
            text === '預約查詢' ||
            text === '查看預約' ||
            text === '預約狀態'
          ) {
            const customerId = userSource.userId;
            if (!customerId) continue;

            const reservationOrders = await getActiveReservationOrdersByCustomerId(customerId);
            if (reservationOrders.length === 0) {
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: '📅 您目前沒有正在進行中的預約單喔！\n如需預約用車，請點選下方選單或輸入上車地點、下車地點與預約乘車時間。😊',
                  },
                ],
              });
              continue;
            }

            const statusItems: CustomerReservationStatusItem[] = [];
            for (const rOrder of reservationOrders) {
              const isAccepted = Boolean(
                rOrder.driver_id &&
                ['accepted', 'arrived', 'in_progress', 'picked_up'].includes(rOrder.status)
              );
              const driver = isAccepted && rOrder.driver_id
                ? await getDriverById(rOrder.driver_id)
                : null;

              statusItems.push({
                orderId: rOrder.id,
                scheduledTimeText: extractScheduledTimeText(rOrder),
                pickupAddress: rOrder.pickup_address,
                dropoffAddress: rOrder.dropoff_address,
                passengerCount: rOrder.passenger_count || 1,
                estimatedFare: rOrder.fare ? Number(rOrder.fare) : null,
                status: rOrder.status,
                isAccepted,
                driverAcknowledged: hasDriverAck(rOrder),
                driverName: driver?.display_name || (isAccepted ? '優質司機' : null),
                carBrand: driver?.car_brand || null,
                plateNumber: driver?.plate_number || null,
                carColor: driver?.car_color || null,
              });
            }

            const statusFlex = createCustomerReservationStatusFlexMessage(statusItems);
            await lineClient.replyMessage({
              replyToken,
              messages: [statusFlex],
            });
            continue;
          } else if (
            text === '結束溝通' || text === '結束對話' || text === '停止溝通'
          ) {
            const customerId = userSource.userId;
            if (customerId) endCustomerChatSession(customerId);
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: '💬 已為您結束與司機的溝通對話。祝您乘車愉快！✨',
                },
              ],
            });
            continue;
          } else if (isExplicitOrderForm) {
            // ==========================================
            // 乘客送出叫車 / 機場預約資訊 (格式解析與派單)
            // ==========================================
            const parsedOrder = preParsedOrder;
            const pickupAddr = parsedOrder.pickupAddress;
            const dropoffAddr = parsedOrder.dropoffAddress || '';

            // 截圖 3 防呆：若客人已有進行中訂單且重貼相同上下車地址（非主動點「另外再叫一台車」），
            // 不得重複建單派第 2 台車！改轉達現任司機或回覆目前尋車進度。
            if (pickupAddr && customerActiveOrders.length > 0) {
              const allowSecond = customerIdForState ? consumeAllowSecondOrder(customerIdForState) : false;
              if (!allowSecond) {
                const duplicateOrder = customerActiveOrders.find((o) =>
                  isDuplicateOrderAddress(pickupAddr, o.pickup_address, dropoffAddr, o.dropoff_address)
                );
                if (duplicateOrder) {
                  const shortId = duplicateOrder.id.slice(-4);
                  const hasDriver = Boolean(
                    duplicateOrder.driver_id &&
                    ['accepted', 'in_progress', 'arrived', 'picked_up'].includes(duplicateOrder.status)
                  );

                  if (hasDriver) {
                    await forwardMessageToDriver(
                      duplicateOrder,
                      `📍 乘客再次確認上下車地址：\n${text}`
                    );
                    await lineClient.replyMessage({
                      replyToken,
                      messages: [
                        {
                          type: 'text',
                          text: `✅ 已將您確認的地址轉達給目前接單的司機夥伴（訂單 #${shortId}）！🚖\n\n（為避免重複派車，系統未幫您重複下單；若您是要另外再叫第二台車，請點下方按鈕）`,
                          quickReply: {
                            items: [
                              {
                                type: 'action',
                                action: {
                                  type: 'message',
                                  label: '➕ 另外再叫一台車',
                                  text: '另外再叫一台車',
                                },
                              },
                            ],
                          },
                        },
                      ],
                    });
                  } else {
                    await lineClient.replyMessage({
                      replyToken,
                      messages: [
                        {
                          type: 'text',
                          text: `⏳ 您這筆行程（#${shortId}，上車點：${duplicateOrder.pickup_address}）目前正在全力為您尋車中，無需重複下單喔！`,
                          quickReply: {
                            items: [
                              {
                                type: 'action',
                                action: {
                                  type: 'message',
                                  label: '🔔 幫我催單加急',
                                  text: '催單加急',
                                },
                              },
                              {
                                type: 'action',
                                action: {
                                  type: 'message',
                                  label: `❌ 取消叫車 #${shortId}`,
                                  text: `取消訂單 #${shortId}`,
                                },
                              },
                              {
                                type: 'action',
                                action: {
                                  type: 'message',
                                  label: '➕ 另外再叫一台車',
                                  text: '另外再叫一台車',
                                },
                              },
                            ],
                          },
                        },
                      ],
                    });
                  }
                  continue;
                }
              }
            }
            const passengerCount = parsedOrder.passengerCount;
            const scheduledTimeText = parsedOrder.scheduledTimeText;
            const customerName = parsedOrder.customerName;
            const customerNote = parsedOrder.note;
            const serviceType = parsedOrder.serviceType;
            const luggage = parsedOrder.luggage;
            const flightNumber = parsedOrder.flightNumber;
            const airportTransferType = parsedOrder.airportTransferType;

            // 需求 1: 必填的至少要有上車地點。
            // 如果沒填卻送出的話，1:1 OA 回覆請至少要填寫上車地點，並再次帶入空白範本。
            if (!pickupAddr) {
              console.log(`[Line Webhook] 乘客 ${userSource.userId} 未填寫上車地點，提示補填並帶入空白範本 (serviceType=${serviceType})`);
              if (serviceType === 'airport') {
                await lineClient.replyMessage({
                  replyToken,
                  messages: [
                    {
                      type: 'text',
                      text: '⚠️ 請至少填寫【上車】地點才能為您安排機場接送喔！請點選下方按鈕重新帶入表格填寫（別忘了填寫行李件數與尺寸）：',
                      quickReply: createAirportRidePromptMessage().quickReply,
                    },
                  ],
                });
              } else {
                const blankRideFillIn = `1. 上車地點：
2. 下車地點：
3. 人數：
4. 乘車時間：`;

                await lineClient.replyMessage({
                  replyToken,
                  messages: [
                    {
                      type: 'text',
                      text: '⚠️ 請至少填寫【1. 上車地點】才能為您安排車輛喔！請點選下方按鈕重新帶入格式填寫：',
                      quickReply: {
                        items: [
                          {
                            type: 'action',
                            action: {
                              type: 'postback',
                              label: '📝 填寫上車地點',
                              data: 'action=service_select&service=city_ride',
                              displayText: '填寫叫車資訊',
                              inputOption: 'openKeyboard',
                              fillInText: blankRideFillIn,
                            },
                          },
                        ],
                      },
                    },
                  ],
                });
              }
              continue;
            }

            // 需求 2: 若上車地點為大面積地標（如大安森林公園、台北車站等且未寫側門/路名），先追問細部位置；下車地點不追問
            if (userSource.userId) {
              const ambiguousLandmark = await detectAmbiguousPickupLandmark(pickupAddr);
              if (ambiguousLandmark) {
                setPendingClarification(userSource.userId, {
                  customerId: userSource.userId,
                  rawText: text,
                  parsedOrder,
                  landmarkName: ambiguousLandmark.landmarkName,
                  options: ambiguousLandmark.options,
                });
                console.log(
                  `[Pickup Clarification] 上車點「${pickupAddr}」命中大型地標「${ambiguousLandmark.landmarkName}」(${ambiguousLandmark.source})，先發起追問`
                );
                await lineClient.replyMessage({
                  replyToken,
                  messages: [
                    createPickupClarificationMessage(
                      ambiguousLandmark.landmarkName,
                      ambiguousLandmark.options
                    ),
                  ],
                });
                continue;
              }
            }

            // 清除可能殘留的舊草稿，直接建單並廣播派單
            if (userSource.userId) {
              clearPendingClarification(userSource.userId);
            }
            await dispatchCustomerOrderFromParsed({
              lineClient,
              replyToken,
              customerId: userSource.userId,
              parsedOrder,
            });
          } else if (
            text === '叫車' ||
            text === '預約叫車' ||
            text === '服務項目' ||
            text === '我要叫車' ||
            text === '開始叫車' ||
            text === '選單' ||
            text === '服務選單'
          ) {
            // 圖文選單點擊呼叫：發送完整服務說明與 6 大服務 Quick Reply 膠囊按鈕
            await lineClient.replyMessage({
              replyToken,
              messages: [createWelcomeServiceMessage()],
            });
            continue;
          } else if (text.includes('市區搭乘')) {
            // 輸入「市區搭乘」時的回覆
            await lineClient.replyMessage({
              replyToken,
              messages: [createCityRidePromptMessage()],
            });
          } else if (text.includes('機場預約') || text.includes('機場接送') || text.includes('機場')) {
            // 輸入「機場預約 / 機場接送」時的回覆
            await lineClient.replyMessage({
              replyToken,
              messages: [createAirportRidePromptMessage()],
            });
          } else if (text.includes('酒後代駕')) {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `您選擇了【${text}】服務 🚕\n💰 計費說明：10公里700元，超過1公里，每公里50元。\n\n請直接輸入您的：\n1. 上車地點\n2. 下車地點\n3. 乘車時間與人數\n\n派單專員將立即為您安排優質司機！`,
                },
              ],
            });
          } else if (
            text.includes('代購代送') ||
            text.includes('包車服務')
          ) {
            // 點擊其他服務按鈕時的引導回覆
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `您選擇了【${text}】服務 🚕\n\n請直接輸入您的：\n1. 上車地點\n2. 下車地點\n3. 乘車時間與人數\n\n派單專員將立即為您安排優質司機！`,
                },
              ],
            });
          } else {
            const currentUserId = userSource.userId;

            // 1. 檢查是否為已有活躍接單的司機（優先判定：若司機於 1:1 OA 輸入文字，自動轉發給乘客）
            if (currentUserId) {
              const driver = await getDriverById(currentUserId);
              if (driver && driver.registered) {
                let driverOrder: Order | undefined;
                const lockedOrderId = getDriverChatOrderId(currentUserId);
                if (lockedOrderId) {
                  const locked = await getOrderById(lockedOrderId);
                  if (
                    locked &&
                    locked.driver_id === currentUserId &&
                    ['accepted', 'arrived', 'picked_up'].includes(locked.status)
                  ) {
                    driverOrder = locked;
                  }
                }
                if (!driverOrder) {
                  driverOrder =
                    (await getActiveOrderByDriverId(currentUserId)) ||
                    (await getScheduledOrdersByDriverId(currentUserId))[0];
                }
                if (driverOrder && driverOrder.customer_id) {
                  const forwarded = await forwardMessageToPassenger(driverOrder, currentUserId, text);
                  if (forwarded) {
                    await lineClient.replyMessage({
                      replyToken,
                      messages: [
                        {
                          type: 'text',
                          text: `✅ 已將您的訊息轉發給乘客！（訂單 #${driverOrder.id.slice(-4)}）`,
                        },
                      ],
                    });
                    continue;
                  }
                }
              }
            }

            // 2. 禮貌簡短確認詞（如截圖 4 的「Ok」、截圖 7 的「好」、或「收到/謝謝/👍」）➔ 保持靜默不洗版、不彈歡迎選單
            if (isPoliteAckMessage(text)) {
              console.log(`🔇 [Polite Ack] 乘客回覆簡短確認詞「${text}」，保持靜默不干擾司機亦不彈歡迎選單。`);
              continue;
            }

            // 3. 檢查是否為處於「與司機溝通」會話中，或已有指派司機進行中訂單之乘客
            if (currentUserId) {
              const customerId = currentUserId;
              let chatOrderId = isCustomerInChatSession(customerId)
                ? getCustomerChatOrderId(customerId)
                : undefined;

              // 若乘客未顯式點選「與司機溝通」，但當前已有司機接單之活躍行程，自動綁定溝通並轉發
              if (!chatOrderId) {
                const activeOrder = assignedOrders[0] || (await getActiveOrderByCustomerId(customerId));
                if (
                  activeOrder &&
                  activeOrder.driver_id &&
                  ['accepted', 'in_progress', 'arrived', 'picked_up'].includes(activeOrder.status)
                ) {
                  chatOrderId = activeOrder.id;
                  startCustomerChatSession(customerId, activeOrder.id);
                }
              }

              if (chatOrderId) {
                const order = await getOrderById(chatOrderId);
                if (
                  order &&
                  order.driver_id &&
                  ['accepted', 'in_progress', 'arrived', 'picked_up'].includes(order.status)
                ) {
                  // 模糊口語第二層輕量 AI 意圖判斷（避免漏接未含關鍵字的隱含取消）
                  const aiIntent = await classifyAmbiguousWithClaude(text, order.status);
                  if (aiIntent === 'implicit_cancel') {
                    const shortId = order.id.slice(-4);
                    await lineClient.replyMessage({
                      replyToken,
                      messages: [
                        {
                          type: 'text',
                          text: `請問您是要【取消】目前已安排司機的行程（#${shortId}，上車點：${order.pickup_address}）嗎？`,
                          quickReply: {
                            items: [
                              {
                                type: 'action',
                                action: {
                                  type: 'message',
                                  label: `🔴 確定取消 #${shortId}`,
                                  text: `確定取消 #${shortId}`,
                                },
                              },
                              {
                                type: 'action',
                                action: {
                                  type: 'message',
                                  label: '🟢 繼續保留行程',
                                  text: '繼續等待司機',
                                },
                              },
                            ],
                          },
                        },
                      ],
                    });
                    continue;
                  }

                  const forwarded = await forwardMessageToDriver(order, text);
                  if (forwarded) {
                    await lineClient.replyMessage({
                      replyToken,
                      messages: [
                        {
                          type: 'text',
                          text: `✅ 已將您的訊息轉發給司機夥伴！🚖\n\n「${text}」`,
                          quickReply: {
                            items: [
                              {
                                type: 'action',
                                action: {
                                  type: 'message',
                                  label: '❌ 結束溝通',
                                  text: '結束溝通',
                                },
                              },
                            ],
                          },
                        },
                      ],
                    });
                    continue;
                  }
                } else {
                  endCustomerChatSession(customerId);
                }
              }
            }

            // 4. 尚無司機接單但客人在問／催單（截圖 7「你幫忙一下囉」等尋車中訊息）➔ 絕不彈歡迎選單！回報進度＋催單/取消/真人按鈕
            if (hasWaitingOrder) {
              const waitingOrder = waitingOrders[0];
              const shortId = waitingOrder.id.slice(-4);
              const aiIntent = await classifyAmbiguousWithClaude(text, waitingOrder.status);

              if (aiIntent === 'implicit_cancel') {
                await lineClient.replyMessage({
                  replyToken,
                  messages: [
                    {
                      type: 'text',
                      text: `請問您是要【取消】目前找車中的訂單（#${shortId}，上車點：${waitingOrder.pickup_address}）嗎？`,
                      quickReply: {
                        items: [
                          {
                            type: 'action',
                            action: {
                              type: 'message',
                              label: `🔴 確定取消 #${shortId}`,
                              text: `確定取消 #${shortId}`,
                            },
                          },
                          {
                            type: 'action',
                            action: {
                              type: 'message',
                              label: '⏳ 繼續等車',
                              text: '繼續等待司機',
                            },
                          },
                        ],
                      },
                    },
                  ],
                });
                continue;
              }

              const waitMins = Math.max(
                1,
                Math.round((Date.now() - new Date(waitingOrder.created_at).getTime()) / 60000)
              );
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `⏳ 您的叫車訂單（#${shortId}，上車點：${waitingOrder.pickup_address}）目前仍在全力為您尋車中（已等待約 ${waitMins} 分鐘），一有司機接單會第一時間通知您！\n\n如需加快派單或調整，請點選下方按鈕：`,
                    quickReply: {
                      items: [
                        {
                          type: 'action',
                          action: {
                            type: 'message',
                            label: '🔔 幫我催單加急',
                            text: '催單加急',
                          },
                        },
                        {
                          type: 'action',
                          action: {
                            type: 'message',
                            label: `❌ 取消叫車 #${shortId}`,
                            text: `取消訂單 #${shortId}`,
                          },
                        },
                        {
                          type: 'action',
                          action: {
                            type: 'message',
                            label: '🙋 找真人客服',
                            text: '找真人',
                          },
                        },
                      ],
                    },
                  },
                ],
              });
              continue;
            }

            // 5. 完全無進行中訂單之一般預設回覆：發送完整歡迎詞與 6 大服務 Quick Reply 按鈕
            await lineClient.replyMessage({
              replyToken,
              messages: [createWelcomeServiceMessage()],
            });
          }
        } else if (event.source.type === 'group') {
          const groupSource = event.source as webhook.GroupSource;
          if (text === '!groupid' || text === '!群組id') {
            await lineClient.replyMessage({
              replyToken,
              messages: [
                {
                  type: 'text',
                  text: `🚕 本群組 ID:\n${groupSource.groupId}`,
                },
              ],
            });
          }
        }
      }

      // ==========================================
      // E. 處理 1:1 位置訊息（乘客回應大地標追問「📍 傳送目前位置」）
      // ==========================================
      if (event.type === 'message' && event.message.type === 'location' && event.source && event.source.type === 'user') {
        const replyToken = 'replyToken' in event ? event.replyToken : undefined;
        const senderUserId = event.source.userId;
        if (!replyToken || !senderUserId) continue;

        if (await isManualTakeoverActive()) {
          console.log('🛑 [Manual Takeover] 人工接管中，略過位置訊息自動處理');
          continue;
        }

        const draft = getPendingClarification(senderUserId);
        if (draft) {
          clearPendingClarification(senderUserId);
          const rawLocAddr = (event.message.address || event.message.title || '').replace(/^\d{3,6}\s*/, '').replace(/^台灣/, '').trim();
          const finalPickup = rawLocAddr
            ? mergePickupWithClarification(draft.parsedOrder.pickupAddress, rawLocAddr)
            : draft.parsedOrder.pickupAddress;

          await dispatchCustomerOrderFromParsed({
            lineClient,
            replyToken,
            customerId: senderUserId,
            parsedOrder: draft.parsedOrder,
            overridePickupAddress: finalPickup,
            overridePickupCoords: {
              lat: event.message.latitude,
              lng: event.message.longitude,
            },
          });
          continue;
        }
      }

      // ==========================================
      // F. 處理 1:1 圖片訊息（雙向現場照片：司機拍現場照傳給乘客 & 乘客拍現場照傳給司機）
      // ==========================================
      if (event.type === 'message' && event.message.type === 'image' && event.source && event.source.type === 'user') {
        const replyToken = 'replyToken' in event ? event.replyToken : undefined;
        const senderUserId = event.source.userId;
        if (!replyToken || !senderUserId) continue;

        // 1. 優先判斷是否為有進行中訂單的已登記司機
        const driver = await getDriverById(senderUserId);
        if (driver && driver.registered) {
          let driverOrder: Order | undefined;
          const lockedOrderId = getDriverChatOrderId(senderUserId);
          if (lockedOrderId) {
            const locked = await getOrderById(lockedOrderId);
            if (
              locked &&
              locked.driver_id === senderUserId &&
              ['accepted', 'arrived', 'picked_up'].includes(locked.status)
            ) {
              driverOrder = locked;
            }
          }
          if (!driverOrder) {
            driverOrder =
              (await getActiveOrderByDriverId(senderUserId)) ||
              (await getScheduledOrdersByDriverId(senderUserId))[0];
          }

          if (driverOrder && driverOrder.customer_id) {
            try {
              const { url } = await downloadAndStoreLineImage(event.message.id);
              let autoMarkedArrived = false;
              if (driverOrder.status === 'accepted' && !driverOrder.note?.includes('[DRIVER_ARRIVED]')) {
                await markDriverArrived(driverOrder.id);
                autoMarkedArrived = true;
              }
              const forwarded = await forwardTripPhotoToPassenger(driverOrder, senderUserId, url);
              if (forwarded) {
                await lineClient.replyMessage({
                  replyToken,
                  messages: [
                    {
                      type: 'text',
                      text: autoMarkedArrived
                        ? `✅ 已將現場照片轉傳給乘客，並自動為您標記「已抵達上車點」！（訂單 #${driverOrder.id.slice(-4)}）`
                        : `✅ 已將現場照片轉傳給乘客！（訂單 #${driverOrder.id.slice(-4)}）`,
                      quickReply: {
                        items: [
                          {
                            type: 'action',
                            action: { type: 'message', label: '🚕 客上', text: '客上' },
                          },
                          {
                            type: 'action',
                            action: { type: 'message', label: '🚫 客人未出現', text: '客人未出現' },
                          },
                        ],
                      },
                    },
                  ],
                });
                continue;
              }
            } catch (photoErr: any) {
              console.error('[Trip Photo Driver->Passenger] 處理失敗:', photoErr.message);
            }
          }
        }

        // 2. 否則檢查是否為有已指派司機之進行中訂單的乘客（雙向現場照轉傳給司機）
        if (await isManualTakeoverActive()) {
          continue;
        }
        const customerOrders = await getActiveOrdersByCustomerId(senderUserId);
        const assignedOrders = customerOrders.filter(
          (o) => o.driver_id && ['accepted', 'in_progress', 'arrived', 'picked_up'].includes(o.status)
        );
        let targetPassengerOrder: Order | undefined;
        const chatOrderId = getCustomerChatOrderId(senderUserId);
        if (chatOrderId) {
          targetPassengerOrder = assignedOrders.find((o) => o.id === chatOrderId);
        }
        if (!targetPassengerOrder && assignedOrders.length > 0) {
          targetPassengerOrder = assignedOrders[0];
        }

        if (targetPassengerOrder && targetPassengerOrder.driver_id) {
          try {
            const { url } = await downloadAndStoreLineImage(event.message.id);
            const forwarded = await forwardTripPhotoToDriver(targetPassengerOrder, url);
            if (forwarded) {
              await lineClient.replyMessage({
                replyToken,
                messages: [
                  {
                    type: 'text',
                    text: `✅ 已將您的現場照片轉傳給接單司機（訂單 #${targetPassengerOrder.id.slice(-4)}），方便司機快速找到您！📸`,
                  },
                ],
              });
              continue;
            }
          } catch (photoErr: any) {
            console.error('[Trip Photo Passenger->Driver] 處理失敗:', photoErr.message);
          }
        }
      }
    } catch (err: any) {
      console.error('[LINE Webhook] 處理單一事件錯誤:', err);
    }
  }
}
