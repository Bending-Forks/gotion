---
title: Demo
icon: circle-play
nav_order: 7
clips:
  - file: first-steps
    title: From sign-up to a first page
    description: Carla signs up, opens her workspace and writes a project plan with headings, a list and a sub-page.
  - file: invite
    title: Inviting a teammate
    description: Alice invites Bob as an Editor. He accepts from his inbox and joins her on the sprint page.
  - file: concurrent
    title: Editing the same line
    description: Alice and Bob type on the same line with a 400 ms delay. Both browsers end up showing the same sentence.
  - file: revoke
    title: Revoking access during an edit
    description: Alice removes Bob from the workspace while he types. His page closes and the old link no longer opens it.
  - file: brute-force
    title: Repeated sign-in attempts
    description: After five wrong passwords, Gotion temporarily blocks sign-in even with the correct password.
  - file: editing-crash
    title: Recovering after an Editing crash
    description: Alice and Bob lose their connection while taking notes. Editing restarts, replays the log and lets them continue on the same page.
  - file: chaos-crowd
    title: Reconnecting 40 collaborators
    description: A viewer watches one of eight active pages as Editing restarts. The dashboard shows all 40 sessions reconnecting.
  - file: kafka
    title: Mentions during a Kafka outage
    description: Alice keeps editing and mentions Bob in a comment while Kafka is paused. The notification reaches his inbox when Kafka resumes.
---

{% for clip in page.clips %}
{% assign path = '/assets/videos/' | append: clip.file | relative_url %}
<h2 id="{{ clip.file }}">{{ clip.title }}</h2>
<p id="{{ clip.file }}-description">{{ clip.description }}</p>
<video controls playsinline preload="metadata" aria-labelledby="{{ clip.file }}" aria-describedby="{{ clip.file }}-description" src="{{ path }}.mp4"></video>
<p class="demo-links"><a href="{{ path }}.mp4" aria-label="Open MP4 · {{ clip.title }}">Open MP4</a> · <a href="{{ path }}.gif" aria-label="View GIF · {{ clip.title }}">View GIF</a></p>
{% endfor %}
