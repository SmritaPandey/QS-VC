import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
    WebinarFields,
    WebinarLayout,
    WebinarPresentation,
    webinarRequest,
    type WebinarData,
} from './WebinarsPage';
import { normalizeWebinarRecord } from '../lib/webinar-client';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export default function WebinarPreviewPage() {
    const { id } = useParams();
    const [data, setData] = useState<WebinarData | null>(null);
    const [error, setError] = useState('');
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        let active = true;
        if (!id || !UUID_REGEX.test(id)) {
            setError('That preview link does not have a valid webinar identifier.');
            return () => { active = false; };
        }
        setError('');
        void webinarRequest(`/${id}`)
            .then(value => {
                if (active) setData(normalizeWebinarRecord(value));
            })
            .catch(cause => {
                if (active) setError(cause.message || 'Could not load webinar preview.');
            });
        return () => { active = false; };
    }, [id]);

    const copyRegistrationUrl = async () => {
        if (!data?.publicId) return;
        const url = `${window.location.origin}/webinars/register/${data.publicId}`;
        try {
            await navigator.clipboard?.writeText(url);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2500);
        } catch {
            // Clipboard access may be denied in headless contexts.
        }
    };

    return (
        <WebinarLayout>
            <div className="webinar-preview-bar">
                <p className="webinar-preview-notice">
                    <span className="mi" aria-hidden="true">visibility</span>
                    Organizer preview · submissions are disabled
                </p>
                <div className="webinar-preview-actions">
                    <Link className="webinar-pill-link" to="/webinars">
                        <span className="mi" aria-hidden="true">arrow_back</span>
                        Back to webinar settings
                    </Link>
                    {data?.publicId && data.published && (
                        <>
                            <button type="button" onClick={() => void copyRegistrationUrl()}>
                                {copied ? 'Copied link' : 'Copy registration link'}
                            </button>
                            <Link className="btn-primary webinar-pill-link" to={`/webinars/register/${data.publicId}`}>
                                Open live page
                            </Link>
                        </>
                    )}
                </div>
            </div>

            {error ? (
                <div className="webinar-alert" role="alert">
                    <strong>Preview unavailable</strong>
                    <p>{error}</p>
                </div>
            ) : data ? (
                <WebinarPresentation data={data}>
                    <form className="webinar-form" onSubmit={e => e.preventDefault()}>
                        <h2>Register to attend</h2>
                        <fieldset disabled>
                            <legend className="sr-only">Registration preview</legend>
                            <label>
                                Name
                                <input placeholder="Your full name" readOnly />
                            </label>
                            <label>
                                Email
                                <input type="email" placeholder="you@organisation.com" readOnly />
                            </label>
                            <WebinarFields disabled fields={data.customFields} answers={{}} onChange={() => {}} />
                            <button className="btn-primary" type="button">Submit registration</button>
                        </fieldset>
                    </form>
                </WebinarPresentation>
            ) : (
                <p className="webinar-loading" role="status">Loading preview…</p>
            )}
        </WebinarLayout>
    );
}
