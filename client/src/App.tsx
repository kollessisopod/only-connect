import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { sessionId, sessionPath } from './lib/session';
import HomeScreen from './screens/home/HomeScreen';
import { SessionGate } from './screens/home/SessionGate';
import { Background } from './components/Background';

const MonitorScreen = lazy(() => import('./screens/monitor/MonitorScreen'));
const ButtonScreen = lazy(() => import('./screens/button/ButtonScreen'));
const AdminScreen = lazy(() => import('./screens/admin/AdminScreen'));
const GalleryScreen = lazy(() => import('./screens/gallery/GalleryScreen'));
// Dev-only fixture pages: each screen renders its presentational view with canned state so it can be
// screenshotted without the API. `?fixture=<id>` selects the fixture; see each screen's DevFixtures.tsx.
const MonitorFixtures = lazy(() => import('./screens/monitor/DevFixtures'));
const WallFixtures = lazy(() => import('./screens/wall/DevFixtures'));
const ButtonFixtures = lazy(() => import('./screens/button/DevFixtures'));
const AdminFixtures = lazy(() => import('./screens/admin/DevFixtures'));

function Loading() {
  return (
    <div className="screen">
      <Background variant="blue">
        <div className="screen__placeholder">
          <small>Loading…</small>
        </div>
      </Background>
    </div>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/" element={<HomeScreen />} />
          <Route path="/monitor" element={<SessionGate><MonitorScreen /></SessionGate>} />
          <Route path="/wall" element={<Navigate to={sessionPath("/player")} replace />} />
          <Route path="/button" element={<Navigate to={sessionPath("/player")} replace />} />
          <Route path="/player" element={<SessionGate><ButtonScreen /></SessionGate>} />
          <Route path="/admin/*" element={sessionId ? <AdminScreen /> : <Navigate to="/" replace />} />
          <Route path="/gallery" element={<GalleryScreen />} />
          <Route path="/dev/monitor" element={<MonitorFixtures />} />
          <Route path="/dev/wall" element={<WallFixtures />} />
          <Route path="/dev/button" element={<ButtonFixtures />} />
          <Route path="/dev/admin/*" element={<AdminFixtures />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}

export default App;
