import { loadMeetingOrigin } from './lib/meeting-origin';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/index.css';
import './styles/actions.css';
import './styles/headings.css';
import './styles/focus.css';
import './styles/responsive-finish.css';
import './styles/theme.css';
import './styles/deployment-looks.css';

function renderApp() {
    ReactDOM.createRoot(document.getElementById('root')!).render(
        <React.StrictMode>
            <App />
        </React.StrictMode>
    );
}
if (import.meta.env.VITE_DEPLOYMENT === 'onprem') void loadMeetingOrigin().then(renderApp);
else renderApp();
