import { describe, it, expect, beforeEach } from 'vitest';
import {
  upsertDriver,
  getDriverById,
  listAllDrivers,
  findDriverByPhoneOrPlate,
  recordDriverCancelPenalty,
  adjustDriverCancelPenalty,
  clearAllDrivers,
} from '../../src/db/queries/drivers.js';
import { createPassengerDriverCancelledFlexMessage } from '../../src/services/flex-messages.js';

describe('Driver Registration Docs, LINE ID & Cancel Penalty Tests', () => {
  beforeEach(async () => {
    await clearAllDrivers();
  });

  it('應完整儲存司機 LINE ID、駕照照片與行照照片，並支援於後台名冊與 LINE ID 反查取得', async () => {
    const saved = await upsertDriver({
      line_user_id: 'U_driver_doc_01',
      line_id: 'mike_flow_88',
      display_name: '阿明司機',
      plate_number: 'TDC-9988',
      car_brand: 'Toyota CC',
      car_color: '珍珠白',
      phone: '0912345678',
      driver_license_photo: 'data:image/jpeg;base64,LICENSE_MOCK',
      vehicle_registration_photo: 'data:image/jpeg;base64,REG_MOCK',
    });

    expect(saved.line_id).toBe('mike_flow_88');
    expect(saved.driver_license_photo).toBe('data:image/jpeg;base64,LICENSE_MOCK');
    expect(saved.vehicle_registration_photo).toBe('data:image/jpeg;base64,REG_MOCK');

    const fetched = await getDriverById('U_driver_doc_01');
    expect(fetched?.line_id).toBe('mike_flow_88');
    expect(fetched?.driver_license_photo).toBe('data:image/jpeg;base64,LICENSE_MOCK');

    const foundByLineId = await findDriverByPhoneOrPlate('mike_flow_88');
    expect(foundByLineId?.line_user_id).toBe('U_driver_doc_01');

    const all = await listAllDrivers();
    expect(all.length).toBe(1);
    expect(all[0].vehicle_registration_photo).toBe('data:image/jpeg;base64,REG_MOCK');
  });

  it('司機媒合成功後取消應自動計違規點數 (+1) 與罰款 (+$100)，並支援幹部後台撤銷調整', async () => {
    await upsertDriver({
      line_user_id: 'U_driver_pen_01',
      line_id: 'driver_pen',
      display_name: '測試司機',
      plate_number: 'ABC-1234',
      car_brand: 'RAV4',
      car_color: '黑',
    });

    const p1 = await recordDriverCancelPenalty({
      driverId: 'U_driver_pen_01',
      orderId: 'ord-cancel-001',
      pickupAddress: '台北101',
      pointsDelta: 1,
      penaltyAmount: 100,
    });
    expect(p1.cancelPenaltyPoints).toBe(1);
    expect(p1.cancelPenaltyAmount).toBe(100);
    expect(p1.driver.penalty_records?.length).toBe(1);
    expect(p1.driver.penalty_records?.[0].order_id).toBe('ord-cancel-001');

    const p2 = await recordDriverCancelPenalty({
      driverId: 'U_driver_pen_01',
      orderId: 'ord-cancel-002',
      pickupAddress: '板橋車站',
      pointsDelta: 1,
      penaltyAmount: 100,
    });
    expect(p2.cancelPenaltyPoints).toBe(2);
    expect(p2.cancelPenaltyAmount).toBe(200);
    expect(p2.driver.penalty_records?.length).toBe(2);

    const adjusted = await adjustDriverCancelPenalty('U_driver_pen_01', -1, -100, '乘客同意免罰');
    expect(adjusted?.cancel_penalty_points).toBe(1);
    expect(adjusted?.cancel_penalty_amount).toBe(100);
    expect(adjusted?.penalty_records?.length).toBe(3);
  });

  it('司機取消後推送給乘客的 Flex Message 應包含相同條件重新叫車與暫時不用按鈕', () => {
    const flex = createPassengerDriverCancelledFlexMessage({
      orderId: 'ord-rebook-test',
      pickupAddress: '台北車站東三門',
      dropoffAddress: '松山機場',
      passengerCount: 2,
    });

    const serialized = JSON.stringify(flex);
    expect(serialized).toContain('action=rebook_cancelled_order&orderId=ord-rebook-test');
    expect(serialized).toContain('action=dismiss_rebook&orderId=ord-rebook-test');
  });
});
