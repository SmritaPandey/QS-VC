-- Inventory metadata only. The gateway still resolves registered extensions.
ALTER TABLE public.room_devices ADD COLUMN IF NOT EXISTS device_ip inet;
