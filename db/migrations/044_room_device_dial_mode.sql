ALTER TABLE public.room_devices
    ADD COLUMN dial_mode text NOT NULL DEFAULT 'registered',
    ADD COLUMN h323_alias text,
    ADD CONSTRAINT room_devices_dial_route CHECK (
        (dial_mode = 'registered' AND h323_alias IS NULL)
        OR (dial_mode = 'sip-ip' AND protocol = 'sip' AND device_ip IS NOT NULL AND h323_alias IS NULL)
        OR (dial_mode = 'h323-alias' AND protocol = 'h323' AND h323_alias IS NOT NULL
            AND h323_alias ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')
    );
