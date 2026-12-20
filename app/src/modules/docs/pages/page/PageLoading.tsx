// docs.page before its page is in. The module's fallback shows the same while the page view's code loads.
import { Skeleton } from "../../shell/ui";
import "./frame.css";

export function PageLoading() {
  return (
    <div className="page dx-view dx-page">
      <div className="dx-page-main">
        <Skeleton rows={6} className="dx-page-loading" />
      </div>
    </div>
  );
}
