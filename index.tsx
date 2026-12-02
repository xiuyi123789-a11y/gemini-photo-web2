
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';

const DevelopmentConsole = React.lazy(()=>import('./components/development/Console'));

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    {/^\/development\/?$/.test(window.location.pathname)
      ? <React.Suspense fallback={<p>正在打开开发管理后台…</p>}><DevelopmentConsole /></React.Suspense>
      : <App />}
  </React.StrictMode>
);
